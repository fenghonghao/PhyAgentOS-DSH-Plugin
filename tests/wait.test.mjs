import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ForgeOperations, ForgeToolClient } from '../packages/core/lib/index.js'
import { startGateway } from './support/gateway.mjs'

async function dispatchAndWait(t, tool, options = {}, abortAfterMs) {
  const gateway = await startGateway(t, { 'base.move': { semantics: 'action', ...tool } })
  const client = new ForgeToolClient(gateway.url)
  const invoked = await client.invoke('base.move', {})
  const controller = new AbortController()
  let timer
  if (abortAfterMs !== undefined) {
    timer = setTimeout(() => controller.abort(), abortAfterMs)
  }
  const startedAt = Date.now()
  try {
    const waited = await client.waitInvocation(invoked.invocationId, {
      timeoutMs: 1000,
      ...options,
      signal: controller.signal,
    })
    return { gateway, invocationId: invoked.invocationId, waited, elapsedMs: Date.now() - startedAt }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test('an aborted wait asks the gateway to cancel and reports the confirmed stop', async t => {
  const { gateway, invocationId, waited } = await dispatchAndWait(t, { hang: true }, {}, 100)

  assert.equal(waited.cancelRequested, true)
  assert.equal(waited.terminal, true)
  assert.equal(waited.timedOut, false)
  assert.equal(waited.phase, 'cancelled')
  assert.ok(gateway.seen.includes(`POST /invocations/${invocationId}/cancel`))
})

test('a gateway that cannot cancel the invocation is asked to stop it', async t => {
  const { gateway, invocationId, waited } = await dispatchAndWait(t, { hang: true, cancel: 'unsupported' }, {}, 100)

  assert.equal(waited.phase, 'stopped')
  assert.ok(gateway.seen.includes(`POST /invocations/${invocationId}/stop`))
})

test('a cancellation that is not confirmed ends the wait after the grace period', async t => {
  const { waited, elapsedMs } = await dispatchAndWait(t, { hang: true, cancel: 'ignored' }, { cancelGraceMs: 200 }, 100)

  assert.equal(waited.cancelRequested, true)
  assert.equal(waited.terminal, false)
  assert.ok(elapsedMs < 2000, `expected the grace period to end the wait, took ${elapsedMs}ms`)
})

test('a status read that fails after the cancellation still reports that a cancellation was requested', async t => {
  const { waited } = await dispatchAndWait(t, { hang: true, statusAfterCancel: 500 }, { cancelGraceMs: 200 }, 100)

  assert.equal(waited.cancelRequested, true)
  assert.equal(waited.terminal, false)
})

test('without an event stream, pollIntervalMs keeps the wait going until the action ends', async t => {
  const { waited } = await dispatchAndWait(t, { events: false, durationMs: 300 }, { pollIntervalMs: 50, timeoutMs: 5000 })

  assert.equal(waited.terminal, true)
  assert.equal(waited.phase, 'completed')
})

test('an event stream that fails with HTTP 500 also falls back to polling', async t => {
  const { waited } = await dispatchAndWait(t, { events: 500, durationMs: 300 }, { pollIntervalMs: 50, timeoutMs: 5000 })

  assert.equal(waited.terminal, true)
  assert.equal(waited.phase, 'completed')
})

test('a status read refused with HTTP 429 keeps the polling going, and a later abort still cancels', async t => {
  const finished = await dispatchAndWait(t, { events: false, durationMs: 300, statusFirst: 429 }, { pollIntervalMs: 50, timeoutMs: 5000 })
  assert.equal(finished.waited.phase, 'completed')

  const { gateway, invocationId, waited } = await dispatchAndWait(t, { events: false, hang: true, statusFirst: 429 }, { pollIntervalMs: 50 }, 200)
  assert.equal(waited.phase, 'cancelled')
  assert.ok(gateway.seen.includes(`POST /invocations/${invocationId}/cancel`))
})

test('the reads after a terminal event end within the grace period once the signal is aborted', async t => {
  const reading = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/events')) {
      return new Response('event: executor_completed\ndata: {"phase":"completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/result')) {
      reading.resolve()
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2000)
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(init.signal.reason)
        }, { once: true })
      })
      return Response.json({ ok: true, data: { status: 'available', result: { status: 'succeeded', outputs: {} } } })
    }
    return Response.json({ ok: true, data: { phase: 'completed' } })
  })
  const controller = new AbortController()
  const waiting = new ForgeToolClient('http://gateway.invalid').waitInvocation('inv-1', {
    signal: controller.signal,
    timeoutMs: 5000,
    cancelGraceMs: 100,
    pollIntervalMs: 20,
  })
  await reading.promise
  const abortedAt = Date.now()
  controller.abort()
  const waited = await waiting
  assert.ok(Date.now() - abortedAt < 1000, `waited ${Date.now() - abortedAt} ms after the abort`)
  assert.equal(waited.phase, 'completed')
  assert.equal(waited.result, null)
})

test('polling still cancels when the signal is aborted', async t => {
  const { gateway, invocationId, waited } = await dispatchAndWait(t, { events: false, hang: true }, { pollIntervalMs: 50 }, 150)

  assert.equal(waited.phase, 'cancelled')
  assert.ok(gateway.seen.includes(`POST /invocations/${invocationId}/cancel`))
})

test('invoke with a known spec skips GET /tools; with a signal it sends no timeout_ms and has no client time limit', async t => {
  const gateway = await startGateway(t, { 'camera.look': { semantics: 'query', durationMs: 300 } })
  const client = new ForgeToolClient(gateway.url, 100)
  const spec = { toolId: 'camera.look', semantics: 'query', endpointId: 'camera', operation: 'look', raw: undefined }
  const controller = new AbortController()

  const invoked = await client.invoke('camera.look', {}, undefined, { spec, signal: controller.signal })
  assert.equal(invoked.httpStatus, 200)
  assert.ok(!gateway.seen.includes('GET /tools'))
  const body = gateway.bodies['POST /tools/camera/look:invoke']
  assert.ok(body !== undefined)
  assert.equal('timeout_ms' in body, false)

  await assert.rejects(client.invoke('camera.look', {}), error => {
    assert.equal(error.httpStatus, undefined)
    return true
  })
})

test('reads that hang after the cancellation do not stretch the grace period', async t => {
  const { waited, elapsedMs } = await dispatchAndWait(t, { hang: true, stallAfterCancel: true }, { cancelGraceMs: 200 }, 100)

  assert.ok(elapsedMs < 1500, `expected the grace period to bound the wait, took ${elapsedMs}ms`)
  assert.equal(waited.cancelRequested, true)
  assert.equal(waited.terminal, false)
})

test('a terminal phase seen after the cancellation is kept when reading the result fails', async t => {
  const { waited } = await dispatchAndWait(t, { durationMs: 150, cancel: 'ignored', resultAfterCancel: 500 }, {}, 100)

  assert.equal(waited.phase, 'completed')
  assert.equal(waited.terminal, true)
  assert.equal(waited.cancelRequested, true)
})

test('ForgeOperations.invocationWait passes the signal and the polling interval on', async t => {
  const gateway = await startGateway(t, { 'base.move': { semantics: 'action', hang: true, events: false } })
  const home = await mkdtemp(join(tmpdir(), 'forge-wait-ops-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const operations = new ForgeOperations({ home, events: false })
  operations.runtimeStatus = async () => ({ status: 'healthy', gatewayUrl: gateway.url })

  const call = await operations.toolCall('demo', 'base.move', {}, { wait: false })
  const waited = await operations.invocationWait('demo', call.invocationId, 60000, {
    signal: AbortSignal.timeout(150),
    pollIntervalMs: 50,
  })

  assert.equal(waited.phase, 'cancelled')
})
