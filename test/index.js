'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { inspect } = require('node:util')
const { once } = require('node:events')
const http = require('node:http')

const publicViewer = require('../src')

const viewer = publicViewer.createViewer({ agent: {} })

const REQUEST_TIMEOUT = 10_000

const listen = async (t, handler) => {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}`
}

const report = { lighthouseVersion: '13.9.0', finalUrl: 'https://example.com' }

const view = async (t, reportUrl, headers) => {
  const url = await listen(t, viewer)
  const res = await fetch(`${url}/?${new URLSearchParams({ url: reportUrl })}`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  })
  return { status: res.status, html: await res.text() }
}

test('Vercel is told to allow requiring got, an ES module', () => {
  const { env } = require('../vercel.json')
  assert.match(env.NODE_OPTIONS, /--experimental-require-module/)
})

test('shows the help without a report', async t => {
  const url = await listen(t, viewer)
  const res = await fetch(url)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /Lighthouse Viewer/)
})

test('renders the report behind the API', async t => {
  const requests = []
  const upstream = await listen(t, (req, res) => {
    requests.push(req)
    res.end(JSON.stringify({ data: { insights: { lighthouse: report } } }))
  })

  const { status, html } = await view(t, upstream, { 'x-api-key': 'key' })

  assert.equal(status, 200)
  assert.match(html, /"finalUrl":"https:\/\/example\.com"/)
  assert.equal(requests[0].headers['x-api-key'], 'key')
})

test('renders a plain report without an API key', async t => {
  const requests = []
  const upstream = await listen(t, (req, res) => {
    requests.push(req)
    res.end(JSON.stringify(report))
  })

  const { html } = await view(t, upstream)

  assert.match(html, /"finalUrl":"https:\/\/example\.com"/)
  assert.equal('x-api-key' in requests[0].headers, false)
})

const fail = query => {
  const req = { url: `/?${query}`, headers: { 'x-api-key': 'secret' } }
  return viewer(req, new http.ServerResponse(req)).then(
    () => assert.fail('expected the report to fail'),
    error => error
  )
}

const failures = [
  [
    'a non 2xx response',
    'HTTPError',
    'ERR_NON_2XX_3XX_RESPONSE',
    { statusCode: 404 }
  ],
  [
    'a body that echoes the key',
    'ParseError',
    'ERR_BODY_PARSE_FAILURE',
    { statusCode: 200, body: 'secret' }
  ],
  [
    'a URL without protocol',
    'RequestError',
    'ERR_INVALID_URL',
    { reportUrl: 'example.com' }
  ],
  [
    'an unsupported protocol',
    'RequestError',
    'ERR_UNSUPPORTED_PROTOCOL',
    { reportUrl: 'ftp://x' }
  ]
]

for (const [title, name, code, { statusCode, body, reportUrl }] of failures) {
  test(`${title} does not expose the API key`, async t => {
    const upstream = await listen(t, (req, res) => {
      res.statusCode = statusCode
      res.end(body)
    })

    const error = await fail(
      new URLSearchParams({ url: reportUrl || upstream })
    )

    assert.equal(error.name, name)
    assert.equal(error.code, code)
    assert.equal(error.statusCode, statusCode)
    assert.equal(error.message, `Report request failed: ${code}`)
    assert.equal(inspect(error, { depth: Infinity }).includes('secret'), false)
  })
}

test('the url query cannot set request options', async t => {
  const requests = []
  const upstream = await listen(t, (req, res) => {
    requests.push(req)
    res.end(JSON.stringify(report))
  })

  const error = await fail(new URLSearchParams({ 'url.prefixUrl': upstream }))

  assert.equal(error.code, 'ERR_INVALID_URL')
  assert.equal(requests.length, 0)
})

const PRIVATE_HOSTS = ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', 'localhost']

const countConnections = async t => {
  const connections = []
  const server = http.createServer((req, res) => res.end(JSON.stringify(report)))
  server.on('connection', socket => connections.push(socket))
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { connections, port: server.address().port }
}

const render = (handler, url) => {
  const req = { url: `/?${new URLSearchParams({ url })}`, headers: {} }
  return handler(req, new http.ServerResponse(req))
}

for (const host of PRIVATE_HOSTS) {
  test(`a report at ${host} is refused without connecting`, async t => {
    const { connections, port } = await countConnections(t)

    await render(viewer, `http://${host}:${port}`)
    assert.equal(connections.length, 1)

    await assert.rejects(render(publicViewer, `http://${host}:${port}`), {
      name: 'RequestError'
    })
    assert.equal(connections.length, 1)
  })
}

test('an https report at a private address is refused without connecting', async t => {
  const { connections, port } = await countConnections(t)
  const url = `https://127.0.0.1:${port}`

  await assert.rejects(render(viewer, url))
  const connectionsWithoutGuard = connections.length
  assert.ok(connectionsWithoutGuard > 0)

  await assert.rejects(render(publicViewer, url), { name: 'RequestError' })
  assert.equal(connections.length, connectionsWithoutGuard)
})

const allowing = (...allowIPAddressList) =>
  publicViewer.createViewer({
    agent: publicViewer.createPublicOnlyAgent({ allowIPAddressList })
  })

test('reports from the same origin share one connection', async t => {
  const { connections, port } = await countConnections(t)
  const handler = allowing('127.0.0.1')

  await render(handler, `http://127.0.0.1:${port}`)
  await render(handler, `http://127.0.0.1:${port}`)

  assert.equal(connections.length, 1)
})

for (const [protocol, agent] of Object.entries(
  publicViewer.createPublicOnlyAgent()
)) {
  test(`${protocol} idle connections are kept as Node's own agent does`, () => {
    const { options } = require(`node:${protocol}`).globalAgent
    assert.equal(agent.options.keepAlive, options.keepAlive)
    assert.equal(agent.options.timeout, options.timeout)
  })
}

test('a redirect to a private address is refused without connecting', async t => {
  const { connections, port } = await countConnections(t)
  const redirect = await listen(t, (req, res) => {
    res.writeHead(302, { location: `http://[::1]:${port}` })
    res.end()
  })
  const onlyRedirectAllowed = allowing('127.0.0.1')

  await render(viewer, redirect)
  assert.equal(connections.length, 1)

  await assert.rejects(render(onlyRedirectAllowed, redirect), {
    name: 'RequestError'
  })
  assert.equal(connections.length, 1)
})
