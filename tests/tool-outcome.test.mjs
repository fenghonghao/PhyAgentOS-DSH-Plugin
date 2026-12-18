import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import {
  ForgeError,
  ForgeToolClient,
  GatewayRequestError,
  dispatchErrorOutcome,
  errorText,
  invocationOutcome,
  queryOutcome,
  receiptInvocationId,
  receiptOutcome,
} from '../packages/core/lib/index.js'

const failure = { code: 'TARGET_NOT_FOUND', message: 'no cup', retryable: true, details: { seen: 0 } }

function query(response, top = {}) {
  return {
    ok: true,
    httpStatus: 200,
    waited: false,
    data: { ok: true, data: { response }, ...top },
  }
}

function available(result) {
  return { ok: true, data: { status: 'available', result } }
}

function waited(over = {}) {
  return {
    ok: true,
    invocationId: 'inv-1',
    phase: 'completed',
    terminal: true,
    timedOut: false,
    via: 'sse',
    status: { ok: true, data: { invocation_id: 'inv-1', phase: 'completed' } },
    result: available({ status: 'succeeded', outputs: { held: true } }),
    outputs: { held: true },
    eventsCount: 1,
    ...over,
  }
}

test('a query succeeds only when its outcome is completed and its result status is succeeded', () => {
  assert.deepEqual(
    queryOutcome(query({ outcome: 'completed', result: { status: 'succeeded', outputs: { n: 1 } } })),
    { kind: 'succeeded', outputs: { n: 1 } },
  )

  assert.deepEqual(
    queryOutcome(query({ outcome: 'completed', result: { status: 'completed', outputs: {} } })),
    { kind: 'failed', message: 'the result status is completed', retryable: false },
  )

  assert.deepEqual(
    queryOutcome(query({ outcome: 'completed', result: { status: 'failed', error: failure } })),
    { kind: 'failed', code: 'TARGET_NOT_FOUND', message: 'no cup', retryable: true, details: { seen: 0 } },
  )

  assert.deepEqual(
    queryOutcome(query({ outcome: 'rejected', error: { code: 'RESOURCE_BUSY', message: 'busy' } })),
    { kind: 'failed', code: 'RESOURCE_BUSY', message: 'busy', retryable: false },
  )

  assert.deepEqual(
    queryOutcome(query({ outcome: 'completed' })),
    { kind: 'failed', message: 'the result status is undefined', retryable: false },
  )

  assert.deepEqual(
    queryOutcome(query({ outcome: 'completed' }, { ok: false })),
    { kind: 'failed', message: 'the gateway rejected the call', retryable: false },
  )

  assert.deepEqual(
    queryOutcome(query({
      outcome: 'completed',
      result: { status: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'lost track' } },
    })),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )

  assert.deepEqual(
    queryOutcome(query({
      outcome: 'completed',
      result: { status: 'failed', error: failure },
      error: { code: 'OUTCOME_UNKNOWN', message: 'lost track' },
    })),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )
})

test('an invocation is judged by its phase and result status, never by its outputs', () => {
  assert.deepEqual(invocationOutcome(waited()), { kind: 'succeeded', outputs: { held: true } })

  const outputs = { error_code: 'EXECUTION_TIMED_OUT', reached_goal: false }
  assert.deepEqual(
    invocationOutcome(waited({ result: available({ status: 'succeeded', outputs }) })),
    { kind: 'succeeded', outputs },
  )

  assert.deepEqual(
    invocationOutcome(waited({ result: available({ status: 'completed', outputs: {} }) })),
    { kind: 'unknown', message: 'invocation inv-1 ended with result status completed' },
  )

  assert.deepEqual(
    invocationOutcome(waited({ phase: 'failed', result: available({ status: 'failed', error: failure }) })),
    { kind: 'failed', code: 'TARGET_NOT_FOUND', message: 'no cup', retryable: true, details: { seen: 0 } },
  )

  assert.deepEqual(
    invocationOutcome(waited({
      phase: 'failed',
      result: null,
      status: { ok: true, data: { invocation_id: 'inv-1', phase: 'failed', error: { code: 'EXECUTION_FAILED', message: 'gripper jammed' } } },
    })),
    {
      kind: 'unknown',
      code: 'EXECUTION_FAILED',
      message: 'invocation inv-1 failed without a retained result: gripper jammed',
    },
  )

  assert.deepEqual(
    invocationOutcome(waited({ phase: 'cancelled', result: null })),
    { kind: 'stopped', message: 'invocation inv-1 was cancelled' },
  )
  assert.deepEqual(
    invocationOutcome(waited({ phase: 'stopped', result: null })),
    { kind: 'stopped', message: 'invocation inv-1 was stopped' },
  )
  assert.deepEqual(
    invocationOutcome(waited({ result: available({ status: 'cancelled', outputs: {} }) })),
    { kind: 'stopped', message: 'invocation inv-1 was cancelled' },
  )

  assert.deepEqual(
    invocationOutcome(waited({ phase: 'unknown', result: null })),
    { kind: 'unknown', message: 'the outcome of invocation inv-1 is unknown' },
  )

  assert.deepEqual(
    invocationOutcome(waited({ terminal: false, timedOut: true, phase: 'running', result: null })),
    { kind: 'unknown', message: 'invocation inv-1 did not reach a terminal phase' },
  )

  assert.deepEqual(
    invocationOutcome(waited({ terminal: false, cancelRequested: true, phase: 'running', result: null })),
    { kind: 'unknown', message: 'cancellation of inv-1 was not confirmed' },
  )

  assert.deepEqual(
    invocationOutcome(waited({ result: null })),
    { kind: 'unknown', message: 'invocation inv-1 has no retained result' },
  )

  assert.deepEqual(
    invocationOutcome(waited({
      result: null,
      status: { ok: true, data: { invocation_id: 'inv-1', phase: 'completed', result: { status: 'succeeded', outputs: { a: 1 } } } },
    })),
    { kind: 'succeeded', outputs: { a: 1 } },
  )

  assert.deepEqual(
    invocationOutcome(waited({
      result: available({ status: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'lost track' } }),
    })),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )

  assert.deepEqual(
    invocationOutcome(waited({
      result: available({ status: 'failed', error: failure }),
      status: { ok: true, data: { invocation_id: 'inv-1', phase: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'lost track' } } },
    })),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )
})

test('OUTCOME_UNKNOWN in the status snapshot wins over a succeeded result read separately', () => {
  assert.deepEqual(
    invocationOutcome(waited({
      status: {
        ok: true,
        data: { invocation_id: 'inv-1', phase: 'completed', result: { status: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'lost track' } } },
      },
    })),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )
})

test('a failed dispatch response that names an invocation is followed unless the gateway refused it before dispatch', () => {
  const late = new GatewayRequestError('POST /x: HTTP 503 late', 503, undefined, 'POST /x', 'inv-9')
  assert.equal(receiptInvocationId(late), 'inv-9')
  const busy = new GatewayRequestError('POST /x: HTTP 503 busy', 503, { code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'busy' }, 'POST /x', 'inv-9')
  assert.equal(receiptInvocationId(busy), undefined)
  assert.equal(receiptInvocationId(new GatewayRequestError('POST /x: HTTP 503', 503, undefined, 'POST /x')), undefined)
  assert.equal(receiptInvocationId(new Error('boom')), undefined)

  const succeeded = { kind: 'succeeded', outputs: { n: 1 } }
  assert.deepEqual(receiptOutcome(late, succeeded), succeeded)
  const unknown = new GatewayRequestError('POST /x: HTTP 500 lost', 500, { code: 'OUTCOME_UNKNOWN', message: 'lost track' }, 'POST /x', 'inv-9')
  assert.deepEqual(receiptOutcome(unknown, succeeded), { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' })
})

test('a failed dispatch is unknown for an action unless the gateway refused it, and keeps the gateway error', () => {
  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('POST /x: HTTP 400 bad arguments', 400, {
        code: 'INVALID_ARGUMENT',
        message: 'bad arguments',
        details: { field: 'xyz' },
      }, 'POST /x'),
      'action',
    ),
    { kind: 'failed', code: 'INVALID_ARGUMENT', message: 'bad arguments', retryable: false, details: { field: 'xyz' } },
  )

  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('POST /x: HTTP 409 lost track', 409, { code: 'OUTCOME_UNKNOWN', message: 'lost track' }, 'POST /x'),
      'action',
    ),
    { kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' },
  )

  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('POST /x: HTTP 503 gateway busy', 503, {
        code: 'FORGE_TOOL_GATEWAY_BUSY',
        message: 'gateway busy',
        retryable: true,
      }, 'POST /x'),
      'action',
    ),
    { kind: 'failed', code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true },
  )

  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('POST /x: HTTP 400 {"raw":"…"}', 400, undefined, 'POST /x'),
      'action',
    ),
    { kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: 'POST /x: HTTP 400', retryable: false },
  )

  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('POST /x: HTTP 503 {}', 503, undefined, 'POST /x'),
      'action',
    ),
    { kind: 'unknown', message: 'POST /x: HTTP 503' },
  )

  const unreachable = new GatewayRequestError('/x: fetch failed')
  assert.deepEqual(dispatchErrorOutcome(unreachable, 'session'), { kind: 'unknown', message: '/x: fetch failed' })
  assert.deepEqual(dispatchErrorOutcome(unreachable, undefined), { kind: 'unknown', message: '/x: fetch failed' })
  assert.deepEqual(
    dispatchErrorOutcome(unreachable, 'query'),
    { kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: '/x: fetch failed', retryable: true },
  )

  assert.deepEqual(
    dispatchErrorOutcome(
      new GatewayRequestError('GET /x: HTTP 404 not found', 404, undefined, 'GET /x'),
      'query',
    ),
    { kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: 'GET /x: HTTP 404', retryable: false },
  )

  assert.deepEqual(
    dispatchErrorOutcome(new ForgeError('FORGE_RUNTIME_STALE', 'skill "a" has no healthy runtime'), 'query'),
    { kind: 'failed', code: 'FORGE_RUNTIME_STALE', message: 'skill "a" has no healthy runtime', retryable: false },
  )

  assert.deepEqual(dispatchErrorOutcome(new Error('boom'), 'action'), { kind: 'unknown', message: 'boom' })
  assert.deepEqual(
    dispatchErrorOutcome(new Error('boom'), 'query'),
    { kind: 'failed', code: 'FORGE_INTERNAL', message: 'boom', retryable: false },
  )

  assert.equal(
    errorText(new GatewayRequestError('POST /x: HTTP 400 {"raw":"…"}', 400, undefined, 'POST /x')),
    'POST /x: HTTP 400',
  )
  assert.equal(
    errorText(new GatewayRequestError('POST /x: HTTP 400 {"raw":"…"}', 400, {
      code: 'INVALID_ARGUMENT',
      message: 'bad arguments',
    }, 'POST /x')),
    'bad arguments',
  )
})

test('a refusal keeps the HTTP status and the gateway error object; an unreachable gateway has neither', async t => {
  const server = createServer((request, response) => {
    request.resume()
    response.statusCode = 400
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'bad', retryable: false, details: { field: 'xyz' } },
    }))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => {
    server.close(resolveClose)
    server.closeAllConnections()
  }))

  const url = `http://127.0.0.1:${server.address().port}`
  const client = new ForgeToolClient(url)
  await assert.rejects(client.invocation('inv-1'), error => {
    assert.ok(error instanceof GatewayRequestError)
    assert.equal(error.httpStatus, 400)
    assert.equal(error.code, 'FORGE_GATEWAY_UNREACHABLE')
    assert.equal(error.request, 'GET /invocations/inv-1')
    assert.deepEqual(error.body, {
      code: 'INVALID_ARGUMENT',
      message: 'bad',
      retryable: false,
      details: { field: 'xyz' },
    })
    return true
  })

  const unreachable = new ForgeToolClient('http://127.0.0.1:1', 1000)
  await assert.rejects(unreachable.invocation('inv-1'), error => {
    assert.ok(error instanceof GatewayRequestError)
    assert.equal(error.httpStatus, undefined)
    assert.equal(error.body, undefined)
    return true
  })
})
