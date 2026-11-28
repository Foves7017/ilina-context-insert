import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { apply } from './index.js'

const TOKEN_ENV = 'ILINA_CONTEXT_INSERT_TOKEN'
const PATH = '/ilina/context/insert'

/** Build a readable request with the endpoint's default headers. */
function request({ method = 'POST', headers = {}, body = '' } = {}) {
  const req = Readable.from(body === '' ? [] : [Buffer.from(body)])
  req.method = method
  req.url = PATH
  req.headers = { 'content-type': 'application/json', ...headers }
  return req
}

/** Capture the response surface the handler writes to. */
function response() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

async function call(route, req) {
  const res = response()
  await route.handler(req, res)
  let body
  if (res.body !== '') {
    try {
      body = JSON.parse(res.body)
    } catch {
      body = res.body
    }
  }
  return { status: res.status, headers: res.headers, body }
}

function harness({ resolveAgent, agents, archived, config } = {}) {
  process.env[TOKEN_ENV] = 'secret'
  const routes = new Map()
  let disposer
  const ctx = {
    effect(fn) {
      disposer = fn()
      return disposer
    },
    get(name) {
      if (name === 'sessionController') {
        return resolveAgent === undefined ? undefined : { resolveAgent }
      }
      if (name === 'agents') return agents
      if (name === 'workspaceRegistry') {
        return archived === undefined ? undefined : { archivedSessionIds: archived }
      }
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => {
          routes.delete(route.path)
        }
      },
    },
  }
  apply(ctx, { tokenEnv: TOKEN_ENV, ...config })
  return {
    ctx,
    routes,
    route: routes.get(config?.path ?? PATH),
    dispose: () => disposer?.(),
  }
}

const AUTH = { authorization: 'Bearer secret' }
const body = (value) => JSON.stringify(value)

test('rejects a missing bearer token', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({ body: body({ sessionId: 's1', text: 'x' }) }))
  assert.equal(res.status, 401)
  assert.equal(res.body.error.code, 'unauthorized')
})

test('rejects a wrong bearer token', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({
    headers: { authorization: 'Bearer other' },
    body: body({ sessionId: 's1', text: 'x' }),
  }))
  assert.equal(res.status, 401)
})

test('rejects non-POST methods', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({ method: 'GET', headers: AUTH }))
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'POST')
})

test('rejects non-JSON content types', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({
    headers: { ...AUTH, 'content-type': 'text/plain' },
    body: 'hello',
  }))
  assert.equal(res.status, 415)
})

test('rejects malformed JSON', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({ headers: AUTH, body: '{' }))
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'invalid_request')
})

test('rejects a missing sessionId', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({ headers: AUTH, body: body({ text: 'x' }) }))
  assert.equal(res.status, 400)
})

test('rejects an oversize body before dispatch', async () => {
  const { route } = harness({
    resolveAgent: async () => ({ agent: {} }),
    config: { maxBodyBytes: 16 },
  })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: 'this body is definitely too large' }),
  }))
  assert.equal(res.status, 413)
  assert.equal(res.body.error.code, 'payload_too_large')
})

test('maps a missing session to 404', async () => {
  const { route } = harness({
    resolveAgent: async () => ({ error: { code: 'session/not-found', message: 'gone' } }),
  })
  const res = await call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: 'x' }) }))
  assert.equal(res.status, 404)
  assert.equal(res.body.error.code, 'session_not_found')
})

test('maps a subagent-owned session to 409', async () => {
  const { route } = harness({
    resolveAgent: async () => ({ error: { code: 'session/agent-busy', message: 'busy' } }),
  })
  const res = await call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: 'x' }) }))
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'session_busy')
})

test('rejects an archived session without resolving it', async () => {
  let resolved = false
  const { route } = harness({
    archived: ['s1'],
    resolveAgent: async () => {
      resolved = true
      return { agent: {} }
    },
  })
  const res = await call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: 'x' }) }))
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'session_archived')
  assert.equal(resolved, false)
})

test('delivers a silent context injection with the default prefix', async () => {
  const followed = []
  const appended = []
  const agent = {
    followup(message) { followed.push(message) },
    session: { append(type, data, opts) { appended.push({ type, data, opts }) } },
  }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: '部署已完成' }),
  }))

  assert.equal(res.status, 202)
  assert.equal(res.body.sessionId, 's1')
  assert.equal(typeof res.body.messageId, 'string')
  assert.equal(followed.length, 0)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'user/message')
  assert.deepEqual(appended[0].opts, { surfaceOp: 'append' })
  const message = appended[0].data
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'ilina-http-content')
  assert.equal(message.source.form, 'notice')
  assert.equal(message.source.summary, '来自外部的上下文')
  assert.equal(message.content[0].text, '来自外部的上下文\n部署已完成')
})

test('appends to the session without waking when wake is false', async () => {
  const followed = []
  const appended = []
  const agent = {
    followup(message) { followed.push(message) },
    session: { append(type, data, opts) { appended.push({ type, data, opts }) } },
  }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', title: '静默', text: '正文', wake: false }),
  }))

  assert.equal(res.status, 202)
  assert.equal(followed.length, 0)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'user/message')
  assert.deepEqual(appended[0].opts, { surfaceOp: 'append' })
  assert.equal(appended[0].data.source.kind, 'ilina-http-content')
  assert.equal(appended[0].data.content[0].text, '静默\n正文')
})

test('falls back to a configured wake true', async () => {
  const followed = []
  const appended = []
  const agent = {
    followup(message) { followed.push(message) },
    session: { append(type, data) { appended.push({ type, data }) } },
  }
  const { route } = harness({ resolveAgent: async () => ({ agent }), config: { wake: true } })
  const res = await call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: '默认唤醒' }) }))

  assert.equal(res.status, 202)
  assert.equal(appended.length, 0)
  assert.equal(followed.length, 1)
})

test('rejects a non-boolean wake', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: 'x', wake: 'yes' }),
  }))

  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'invalid_request')
})

test('summarizes with the title and bounds it to one line', async () => {
  const calls = []
  const agent = { followup(message) { calls.push(message) } }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const long = '很长的标题'.repeat(40)
  await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: '正文', title: long, wake: true }),
  }))

  const summary = calls[0].source.summary
  assert.equal(summary.length, 120)
  assert.equal(summary.startsWith('很长的标题'), true)
  assert.equal(summary.endsWith('…'), true)
})

test('uses title as the prefix line', async () => {
  const calls = []
  const agent = { followup(message) { calls.push(message) } }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', title: '自定义标题', text: '正文', wake: true }),
  }))

  assert.equal(res.status, 202)
  assert.equal(calls[0].content[0].text, '自定义标题\n正文')
  assert.equal(calls[0].source.summary, '自定义标题')
})

test('requires text', async () => {
  const { route } = harness({ resolveAgent: async () => ({ agent: {} }) })
  const res = await call(route, request({ headers: AUTH, body: body({ sessionId: 's1' }) }))
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'invalid_request')
})

test('ignores a legacy summary field', async () => {
  const calls = []
  const agent = { followup(message) { calls.push(message) } }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: '正文', summary: '不该出现', wake: true }),
  }))

  assert.equal(res.status, 202)
  assert.equal(calls[0].content[0].text, '来自外部的上下文\n正文')
  assert.equal(calls[0].source.summary, '来自外部的上下文')
})

test('omits the prefix when frame is disabled', async () => {
  const calls = []
  const agent = { followup(message) { calls.push(message) } }
  const { route } = harness({
    resolveAgent: async () => ({ agent }),
    config: { frame: false },
  })
  const res = await call(route, request({
    headers: AUTH,
    body: body({ sessionId: 's1', text: '第一行\n第二行', wake: true }),
  }))

  assert.equal(res.status, 202)
  assert.equal(calls[0].content[0].text, '第一行\n第二行')
})

test('serializes concurrent deliveries per session', async () => {
  const received = []
  const agent = { followup(message) { received.push(message.content[0].text) } }
  const resolveAgent = async () => {
    await new Promise(resolve => setTimeout(resolve, 5))
    return { agent }
  }
  const { route } = harness({ resolveAgent })

  const [first, second] = await Promise.all([
    call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: 'first', wake: true }) })),
    call(route, request({ headers: AUTH, body: body({ sessionId: 's1', text: 'second', wake: true }) })),
  ])

  assert.equal(first.status, 202)
  assert.equal(second.status, 202)
  assert.equal(received.length, 2)
  assert.match(received[0], /first/)
  assert.match(received[1], /second/)
})

test('removes its route on disposal', () => {
  const { routes, dispose } = harness({ resolveAgent: async () => ({ agent: {} }) })
  assert.equal(routes.has(PATH), true)
  dispose()
  assert.equal(routes.has(PATH), false)
})

test('fails activation when the token environment variable is missing', () => {
  delete process.env[TOKEN_ENV]
  assert.throws(
    () => apply({
      effect: (fn) => fn(),
      get: () => undefined,
      webServer: { register: () => () => {} },
    }, { tokenEnv: TOKEN_ENV }),
    /must be set before startup/,
  )
})

test('serves over a real HTTP listener', async () => {
  const appended = []
  const agent = {
    followup() { throw new Error('the default delivery must not wake the agent') },
    session: { append(type, data, opts) { appended.push({ type, data, opts }) } },
  }
  const { route } = harness({ resolveAgent: async () => ({ agent }) })
  const server = http.createServer((req, res) => {
    void route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const res = await fetch(`http://127.0.0.1:${String(address.port)}${PATH}`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', text: 'hello over http' }),
    })
    assert.equal(res.status, 202)
    const payload = await res.json()
    assert.equal(payload.sessionId, 's1')
    assert.equal(appended.length, 1)
    assert.match(appended[0].data.content[0].text, /hello over http/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
