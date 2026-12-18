import assert from 'node:assert/strict'
import { test } from 'node:test'

import { eventLog, setupCode } from './support/code.mjs'

const ok = outputs => ({ status: 'succeeded', outputs })
const ARM = 'arm = forge.skill("forge2-minimal")\n'
const record = result => result.calls.map(call => [
  call.tool,
  call.status,
  call.cancelRequested ?? false,
  call.startedEarlier ?? false,
])

test('two started actions run at the same time and wait() returns their outputs', async t => {
  const { operations } = await setupCode(t, {
    'left.move': { semantics: 'action', durationMs: 400, result: ok({ arm: 'left' }) },
    'right.move': { semantics: 'action', durationMs: 400, result: ok({ arm: 'right' }) },
  })
  const result = await operations.codeRun('s', `${ARM}import time
started = time.monotonic()
left = arm.start("left.move")
right = arm.start("right.move")
a = left.wait()
b = right.wait()
print(a, b, time.monotonic() - started < 0.7)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'arm': 'left'} {'arm': 'right'} True\n")
  assert.deepEqual(record(result), [
    ['left.move', 'succeeded', false, false],
    ['right.move', 'succeeded', false, false],
  ])
})

test('a refusal raises at start and a failure raises at wait', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', http: 400 },
    'gripper.pick': {
      semantics: 'action',
      result: { status: 'failed', error: { code: 'TARGET_NOT_FOUND', message: 'no such target' } },
    },
  })
  const result = await operations.codeRun('s', `${ARM}try:
  arm.start("base.move")
except ToolError as e:
  print("start", e.code)
h = arm.start("gripper.pick")
try:
  h.wait()
except ToolError as e:
  print("wait", e.code, e.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'start REFUSED\nwait TARGET_NOT_FOUND inv-1\n')
  assert.deepEqual(record(result), [
    ['base.move', 'failed', false, false],
    ['gripper.pick', 'failed', false, false],
  ])
})

test('cancel() stops an action, and a session through stop when the gateway cannot cancel it', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
    'base.patrol': { semantics: 'session', hang: true, cancel: 'unsupported' },
  })
  const result = await operations.codeRun('s', `${ARM}m = arm.start("base.move")
p = arm.start("base.patrol")
print(m.cancel(), p.cancel(), m.done())
try:
  m.wait()
except ToolStopped as e:
  print(type(e).__name__, e.invocation_id, m.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'stopped stopped True\nToolStopped inv-1 inv-1\n')
  assert.deepEqual(record(result), [
    ['base.move', 'stopped', true, false],
    ['base.patrol', 'stopped', true, false],
  ])
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.equal(gateway.seen.includes('POST /invocations/inv-2/stop'), true)
})

test('wait(timeout) raises TimeoutError and leaves the call running', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', durationMs: 500 },
  })
  const result = await operations.codeRun('s', `${ARM}h = arm.start("base.move")
try:
  h.wait(timeout=0.1)
except TimeoutError:
  print("timeout", h.done())
print(h.wait(), h.done())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'timeout False\n{} True\n')
  assert.deepEqual(record(result), [['base.move', 'succeeded', false, false]])
})

test('a call handle stays usable in the next run, and the record follows the call', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', durationMs: 400, result: ok({ arrived: true }) },
  })
  const first = await operations.codeRun('s', `${ARM}h = arm.start("base.move")`)
  assert.equal(first.ok, true)
  assert.deepEqual(first.calls.map(call => [call.status, call.invocationId]), [['running', 'inv-1']])
  const second = await operations.codeRun('s', 'print(h.wait())')
  assert.equal(second.ok, true)
  assert.equal(second.output, "{'arrived': True}\n")
  assert.deepEqual(record(second), [['base.move', 'succeeded', false, true]])
  const third = await operations.codeRun('s', 'print(h.wait(), h.done())')
  assert.equal(third.ok, true)
  assert.equal(third.output, "{'arrived': True} True\n")
  assert.deepEqual(record(third), [])
})

test('a stop cancels the calls that run in the background', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  const result = await operations.codeRun('s', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`, { timeoutMs: 300 })
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.ended, false)
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.deepEqual(record(result), [['base.move', 'stopped', true, false]])
  const next = await operations.codeRun('s', `try:
  h.wait()
except ToolStopped:
  print("stopped")`)
  assert.equal(next.ok, true)
  assert.equal(next.output, 'stopped\n')
})

test('reset and the end of a conversation cancel its running calls', async t => {
  const { operations, gateway, home } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  await operations.codeRun('a', `${ARM}h = arm.start("base.move")`)
  const reset = await operations.codeRun('a', 'h', { reset: true })
  assert.equal(reset.ok, false)
  assert.match(reset.error, /NameError/)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.deepEqual(record(reset), [['base.move', 'stopped', true, true]])
  await operations.codeRun('b', `${ARM}h = arm.start("base.move")`)
  await operations.codeDispose('b')
  assert.equal(gateway.seen.includes('POST /invocations/inv-2/cancel'), true)
  await eventLog(home, '"session":"b","cancelled":1,"unconfirmed":[]')
})

test('an abnormal receipt is judged the same way by a call and by start()', async t => {
  const { operations } = await setupCode(t, {
    'odd.ok': { semantics: 'action', acceptStatus: 200, durationMs: 100, result: ok({ n: 1 }) },
    'odd.blind': { semantics: 'action', noInvocationId: true },
  })
  const direct = await operations.codeRun('s', `${ARM}print(arm.odd.ok(), arm.start("odd.ok").wait())`)
  assert.equal(direct.ok, true)
  assert.equal(direct.output, "{'n': 1} {'n': 1}\n")
  const blind = await operations.codeRun('s', `${ARM}try:
  arm.odd.blind()
except OutcomeUnknown:
  print("unknown")
try:
  arm.start("odd.blind")
except OutcomeUnknown:
  print("unknown")`)
  assert.equal(blind.ok, true)
  assert.equal(blind.output, 'unknown\nunknown\n')
})

test('a failed dispatch response that names an invocation is followed by a call and by start(), and a stop cancels it', async t => {
  const { operations, gateway } = await setupCode(t, {
    'odd.late': { semantics: 'action', acceptStatus: 503, durationMs: 100, result: ok({ n: 1 }) },
    'odd.hang': { semantics: 'action', acceptStatus: 503, hang: true },
  })
  const done = await operations.codeRun('s', `${ARM}print(arm.odd.late(), arm.start("odd.late").wait())`)
  assert.equal(done.ok, true)
  assert.equal(done.output, "{'n': 1} {'n': 1}\n")
  assert.deepEqual(done.calls.map(call => [call.status, call.invocationId]), [['succeeded', 'inv-1'], ['succeeded', 'inv-2']])
  const stopped = await operations.codeRun('s', 'arm.odd.hang()', { timeoutMs: 300 })
  assert.equal(stopped.interrupted, 'timeout')
  assert.equal(gateway.seen.includes('POST /invocations/inv-3/cancel'), true)
  assert.deepEqual(stopped.calls.map(call => [call.status, call.invocationId, call.cancelRequested]), [['stopped', 'inv-3', true]])
})

test('the end of a conversation logs actions whose stop was not confirmed, including ones accepted late', async t => {
  const { operations, gateway, home } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true, acceptAfterMs: 300, cancel: 'ignored' },
  })
  const b = operations.codeRun('b', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`)
  const c = operations.codeRun('c', `${ARM}arm.base.move()`)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(gateway.seen.filter(entry => entry === 'POST /tools/base.move:invoke').length, 2)
  await Promise.all([operations.codeDispose('b'), operations.codeDispose('c')])
  await Promise.all([b, c])
  const cancels = gateway.seen.filter(entry => entry.startsWith('POST /invocations/') && entry.endsWith('/cancel'))
  assert.deepEqual([...cancels].sort(), ['POST /invocations/inv-1/cancel', 'POST /invocations/inv-2/cancel'])
  await eventLog(home, '"session":"b","cancelled":1')
  const log = await eventLog(home, '"session":"c","cancelled":1')
  const events = log
    .split('\n')
    .filter(line => line.includes('"event":"code.dispose"'))
    .map(line => JSON.parse(line))
  assert.deepEqual(events.map(event => event.session).sort(), ['b', 'c'])
  for (const event of events) {
    assert.equal(event.cancelled, 1)
    assert.equal(event.unconfirmed.length, 1)
    const item = event.unconfirmed[0]
    assert.deepEqual(Object.keys(item).sort(), ['invocationId', 'skill', 'tool'])
    assert.equal(item.skill, 'forge2-minimal')
    assert.equal(item.tool, 'base.move')
  }
  assert.notEqual(events[0].unconfirmed[0].invocationId, events[1].unconfirmed[0].invocationId)
})

test('a stop while start() waits for the gateway to accept still cancels the call', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true, acceptAfterMs: 300 },
  })
  const result = await operations.codeRun('s', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`, { timeoutMs: 100 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.deepEqual(record(result), [['base.move', 'stopped', true, false]])
})

test('a query can be started too, and start() returns before it finishes', async t => {
  const { operations } = await setupCode(t, {
    'camera.look': { semantics: 'query', durationMs: 300, result: ok({ n: 1 }) },
  })
  const result = await operations.codeRun('s', `${ARM}import time
started = time.monotonic()
h = arm.start("camera.look")
quick = time.monotonic() - started < 0.2
print(quick, h.wait(), h.done(), h.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "True {'n': 1} True None\n")
  assert.deepEqual(record(result), [['camera.look', 'succeeded', false, false]])
})
