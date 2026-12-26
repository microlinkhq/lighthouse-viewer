'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { inspect } = require('node:util')
const { once } = require('node:events')
const http = require('node:http')

const viewer = require('../src')

const listen = async (t, handler) => {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

const report = { lighthouseVersion: '13.9.0', finalUrl: 'https://example.com' }

const view = async (t, reportUrl, headers) => {
  const url = await listen(t, viewer)
  const res = await fetch(`${url}/?${new URLSearchParams({ url: reportUrl })}`, {
    headers
  })
  return { status: res.status, html: await res.text() }
}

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

test('a failed report does not expose the API key', async t => {
  const upstream = await listen(t, (req, res) => {
    res.statusCode = 404
    res.end('{}')
  })
  const req = {
    url: `/?${new URLSearchParams({ url: upstream })}`,
    headers: { 'x-api-key': 'secret' }
  }

  await assert.rejects(viewer(req, new http.ServerResponse(req)), error => {
    assert.equal(error.code, 'ERR_NON_2XX_3XX_RESPONSE')
    assert.equal(inspect(error).includes('secret'), false)
    return true
  })
})
