import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { ForgeOperations, ForgeToolClient } from '../packages/core/lib/index.js'

register('../scripts/support/stub-loader.mjs', import.meta.url)
const { apply } = await import('../packages/skill/lib/index.js')

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const mcp = join(root, 'packages/mcp/bin/forge-mcp.mjs')

function startServer(handler) {
  return new Promise((resolveListen, rejectListen) => {
    const server = createServer(handler)
    server.on('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolveListen({ server, url: `http://127.0.0.1:${port}` })
    })
  })
}

function closeServer(server) {
  return new Promise(resolveClose => {
    server.close(() => resolveClose())
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  })
}

test('waitInvocation subscribes via SSE, ignores keepalive, wakes immediately on terminal event', async () => {
  const seen = []
  let phase = 'running'
  let terminalOutputs = null
  let emittedAt = 0

  const { server, url } = await startServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (req.url === '/invocations/inv-1/events') {
      assert.match(String(req.headers.accept ?? ''), /text\/event-stream/)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      res.write(': keepalive\n\n')
      res.write(`id: 0\nevent: progress\ndata: ${JSON.stringify({ sequence: 0, type: 'progress', data: { step: 'approach' } })}\n\n`)
      setTimeout(() => {
        phase = 'completed'
        terminalOutputs = { held: true, width_m: 0.054 }
        emittedAt = Date.now()
        res.write(`id: 1\nevent: executor_completed\ndata: ${JSON.stringify({ sequence: 1, type: 'executor_completed', data: { phase: 'completed' } })}\n\n`)
        res.end()
      }, 60)
      return
    }
    if (req.url === '/invocations/inv-1') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: 'inv-1',
          phase,
          ...(terminalOutputs === null ? {} : { result: { status: 'completed', outputs: terminalOutputs } }),
        },
      }))
      return
    }
    if (req.url === '/invocations/inv-1/result') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: 'inv-1',
          status: terminalOutputs === null ? 'pending' : 'available',
          ...(terminalOutputs === null ? {} : { result: { status: 'completed', outputs: terminalOutputs } }),
        },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const client = new ForgeToolClient(url)
    const received = []
    const outcome = await client.waitInvocation('inv-1', {
      timeoutMs: 5000,
      onEvent: ev => received.push(ev),
    })
    const wakeLatencyMs = Date.now() - emittedAt

    assert.equal(outcome.ok, true)
    assert.equal(outcome.via, 'sse')
    assert.equal(outcome.terminal, true)
    assert.equal(outcome.timedOut, false)
    assert.equal(outcome.phase, 'completed')
    assert.deepEqual(outcome.outputs, { held: true, width_m: 0.054 })
    assert.equal(outcome.eventsCount, 2)
    assert.equal(outcome.lastEventId, '1')
    assert.deepEqual(received.map(ev => ev.event), ['progress', 'executor_completed'])
    assert.ok(wakeLatencyMs < 300, `expected immediate SSE wake-up, got ${wakeLatencyMs}ms`)
    assert.ok(seen.includes('GET /invocations/inv-1/events'))
  } finally {
    await closeServer(server)
  }
})

test('waitInvocation reconnects with Last-Event-ID across transient stream close and recovers from 410 Gone', async () => {
  const lastEventIds = []
  let attempt = 0
  let phase = 'running'

  const { server, url } = await startServer((req, res) => {
    if (req.url === '/invocations/inv-reconn/events') {
      attempt += 1
      lastEventIds.push(req.headers['last-event-id'] ?? null)
      if (attempt === 1) {
        // Emit event 0 then close connection prematurely before terminal.
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`id: 0\nevent: progress\ndata: ${JSON.stringify({ sequence: 0, type: 'progress', data: {} })}\n\n`)
        res.end()
        return
      }
      if (attempt === 2) {
        // Simulate 410 Gone (retained event window moved past Last-Event-ID).
        res.writeHead(410, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, msg: 'Last-Event-ID is older than retained event history', oldest_event_id: 2 }))
        return
      }
      // Attempt 3: cursor cleared after 410, now deliver terminal event.
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      phase = 'completed'
      res.write(`id: 2\nevent: executor_completed\ndata: ${JSON.stringify({ sequence: 2, type: 'executor_completed', data: {} })}\n\n`)
      res.end()
      return
    }
    if (req.url === '/invocations/inv-reconn') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: 'inv-reconn', phase } }))
      return
    }
    if (req.url === '/invocations/inv-reconn/result') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: 'inv-reconn',
          status: phase === 'completed' ? 'available' : 'pending',
          result: phase === 'completed' ? { status: 'completed', outputs: { recovered: true } } : undefined,
        },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const client = new ForgeToolClient(url)
    const outcome = await client.waitInvocation('inv-reconn', {
      timeoutMs: 5000,
      reconnectDelayMs: 20,
      maxReconnects: 5,
    })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.via, 'sse')
    assert.equal(outcome.phase, 'completed')
    assert.deepEqual(outcome.outputs, { recovered: true })
    assert.deepEqual(lastEventIds, [null, '0', null])
  } finally {
    await closeServer(server)
  }
})

test('waitInvocation returns timedOut without retrying action and propagates failed/unknown phases', async () => {
  let invokeCalls = 0

  const { server, url } = await startServer((req, res) => {
    if (req.url === '/tools') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          tools: [
            { tool_id: 'manipulation.pick', semantics: 'action', endpoint_id: 'manipulation', operation: 'pick' },
            { tool_id: 'perception.get_scene', semantics: 'query', endpoint_id: 'perception', operation: 'get_scene' },
          ],
        },
      }))
      return
    }
    if (req.url === '/tools/manipulation.pick:invoke') {
      invokeCalls += 1
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const parsed = JSON.parse(body)
        // Action invoke omits timeout_ms by default so gateway uses configured tools.invoke_timeout_ms.
        assert.equal('timeout_ms' in parsed, false)
        res.statusCode = 202
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ ok: true, data: { invocation_id: 'inv-slow', phase: 'dispatching' } }))
      })
      return
    }
    if (req.url === '/invocations/inv-slow/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      // Intentionally stay open past client timeout.
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n')
      }, 80)
      req.on('close', () => clearInterval(timer))
      return
    }
    if (req.url === '/invocations/inv-slow') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: 'inv-slow', phase: 'running' } }))
      return
    }
    if (req.url === '/invocations/inv-slow/result') {
      res.statusCode = 202
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: 'inv-slow', status: 'pending' } }))
      return
    }
    if (req.url === '/invocations/inv-fail/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`id: 0\nevent: executor_failed\ndata: ${JSON.stringify({ sequence: 0, type: 'executor_failed', data: {} })}\n\n`)
      res.end()
      return
    }
    if (req.url === '/invocations/inv-fail') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: 'inv-fail',
          phase: 'failed',
          error: { code: 'TARGET_OUT_OF_REACH', message: 'out of reach', retryable: false },
        },
      }))
      return
    }
    if (req.url === '/invocations/inv-fail/result') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: 'inv-fail',
          status: 'available',
          result: {
            status: 'failed',
            outputs: { held: false },
            error: { code: 'TARGET_OUT_OF_REACH', message: 'out of reach', retryable: false },
          },
        },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const client = new ForgeToolClient(url)
    const invoked = await client.invoke('manipulation.pick', { object: 'red cube' })
    assert.equal(invoked.httpStatus, 202)
    assert.equal(invoked.invocationId, 'inv-slow')

    const timedOut = await client.waitInvocation('inv-slow', { timeoutMs: 180 })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.terminal, false)
    assert.equal(timedOut.timedOut, true)
    assert.equal(timedOut.phase, 'running')
    assert.equal(timedOut.via, 'sse')
    assert.equal(invokeCalls, 1, 'timeout must never re-invoke physical action')

    const failed = await client.waitInvocation('inv-fail', { timeoutMs: 2000 })
    assert.equal(failed.ok, false)
    assert.equal(failed.terminal, true)
    assert.equal(failed.timedOut, false)
    assert.equal(failed.phase, 'failed')
    assert.deepEqual(failed.outputs, { held: false })
    assert.equal(failed.error.code, 'TARGET_OUT_OF_REACH')
  } finally {
    await closeServer(server)
  }
})

test('waitInvocation degrades cleanly to snapshot when legacy gateway returns 404 on /events', async () => {
  const { server, url } = await startServer((req, res) => {
    if (req.url === '/invocations/inv-legacy/events') {
      res.statusCode = 404
      res.end('not found')
      return
    }
    if (req.url === '/invocations/inv-legacy') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: 'inv-legacy', phase: 'completed' } }))
      return
    }
    if (req.url === '/invocations/inv-legacy/result') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: { invocation_id: 'inv-legacy', status: 'available', result: { status: 'completed', outputs: { legacy: true } } },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const client = new ForgeToolClient(url)
    const outcome = await client.waitInvocation('inv-legacy', { timeoutMs: 2000 })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.via, 'snapshot')
    assert.equal(outcome.terminal, true)
    assert.deepEqual(outcome.outputs, { legacy: true })
  } finally {
    await closeServer(server)
  }
})

test('ForgeOperations.toolCall waits via SSE by default and supports wait=false + invocationWait', async () => {
  const home = await mkdtemp(join(tmpdir(), 'forge-sse-ops-'))
  let seq = 0
  const states = new Map()

  const { server, url } = await startServer((req, res) => {
    if (req.url === '/tools') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: { tools: [{ tool_id: 'manipulation.pick', semantics: 'action' }] },
      }))
      return
    }
    if (req.url === '/tools/manipulation.pick:invoke') {
      seq += 1
      const id = `inv-${seq}`
      states.set(id, { phase: 'running', outputs: null })
      res.statusCode = 202
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: id, phase: 'dispatching' } }))
      return
    }
    const eventsMatch = req.url?.match(/^\/invocations\/([^/]+)\/events$/)
    if (eventsMatch) {
      const id = eventsMatch[1]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      setTimeout(() => {
        states.set(id, { phase: 'completed', outputs: { picked: id } })
        res.write(`id: 0\nevent: executor_completed\ndata: ${JSON.stringify({ sequence: 0, type: 'executor_completed', data: { phase: 'completed' } })}\n\n`)
        res.end()
      }, 40)
      return
    }
    const resultMatch = req.url?.match(/^\/invocations\/([^/]+)\/result$/)
    if (resultMatch) {
      const id = resultMatch[1]
      const st = states.get(id)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        ok: true,
        data: {
          invocation_id: id,
          status: st?.outputs ? 'available' : 'pending',
          ...(st?.outputs ? { result: { status: 'completed', outputs: st.outputs } } : {}),
        },
      }))
      return
    }
    const statusMatch = req.url?.match(/^\/invocations\/([^/]+)$/)
    if (statusMatch) {
      const id = statusMatch[1]
      const st = states.get(id)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { invocation_id: id, phase: st?.phase ?? 'unknown' } }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const ops = new ForgeOperations({ home })
    ops.runtimeStatus = async () => ({ status: 'healthy', gatewayUrl: url })

    // 1. Default wait=true blocks over SSE and returns final outputs directly.
    const waited = await ops.toolCall('demo-skill', 'manipulation.pick', { object: 'cube' })
    assert.equal(waited.ok, true)
    assert.equal(waited.waited, true)
    assert.equal(waited.via, 'sse')
    assert.equal(waited.terminal, true)
    assert.equal(waited.phase, 'completed')
    assert.deepEqual(waited.outputs, { picked: 'inv-1' })

    // 2. wait=false returns 202 immediately; invocationWait finishes via SSE.
    const asyncCall = await ops.toolCall('demo-skill', 'manipulation.pick', { object: 'box' }, { wait: false })
    assert.equal(asyncCall.httpStatus, 202)
    assert.equal(asyncCall.waited, false)
    assert.equal(asyncCall.invocationId, 'inv-2')

    const finished = await ops.invocationWait('demo-skill', 'inv-2', 5000)
    assert.equal(finished.ok, true)
    assert.equal(finished.via, 'sse')
    assert.equal(finished.phase, 'completed')
    assert.deepEqual(finished.outputs, { picked: 'inv-2' })
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('DSH plugin and MCP server expose forge_invocation_wait and SSE wait params on forge_tool_call', async () => {
  const registered = []
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined },
    effect: fn => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => undefined },
    on: () => () => undefined,
    inject: (_keys, callback) => callback(ctx),
    skills: {
      registerProvider: () => () => undefined,
      register: () => () => undefined,
    },
    tools: {
      register: def => { registered.push(def); return () => undefined },
    },
    systemPrompt: { section: () => () => undefined },
  }
  apply(ctx, { home: '/tmp/forge-sse-surface-test' })

  const toolCallDef = registered.find(t => t.name === 'forge_tool_call')
  const waitDef = registered.find(t => t.name === 'forge_invocation_wait')
  assert.ok(toolCallDef, 'forge_tool_call must be registered')
  assert.ok(waitDef, 'forge_invocation_wait must be registered')
  assert.equal(toolCallDef.parameters.wait.type, 'boolean')
  assert.equal(toolCallDef.parameters.wait_timeout_ms.type, 'integer')
  assert.equal(waitDef.parameters.invocation_id.required, true)

  // Verify MCP server exposes the same tools and schemas.
  const home = await mkdtemp(join(tmpdir(), 'forge-mcp-sse-'))
  const child = execFile(process.execPath, [mcp], { env: { ...process.env, DSH_FORGE_HOME: home } })
  const responses = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim().length > 0) responses.push(JSON.parse(line))
    }
  })
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
    for (let i = 0; i < 100 && responses.length < 1; i += 1) {
      await new Promise(r => setTimeout(r, 30))
    }
    const tools = responses[0].result.tools
    const mcpCall = tools.find(t => t.name === 'forge_tool_call')
    const mcpWait = tools.find(t => t.name === 'forge_invocation_wait')
    assert.ok(mcpCall?.inputSchema?.properties?.wait, 'MCP forge_tool_call must expose wait')
    assert.ok(mcpCall?.inputSchema?.properties?.wait_timeout_ms, 'MCP forge_tool_call must expose wait_timeout_ms')
    assert.ok(mcpWait, 'MCP must expose forge_invocation_wait')
  } finally {
    child.kill()
    await rm(home, { recursive: true, force: true })
  }
})
