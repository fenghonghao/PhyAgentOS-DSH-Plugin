import assert from 'node:assert/strict'
import { test } from 'node:test'

import { eventLog, setupCode } from './support/code.mjs'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const wire = bytes => ({ type: 'image', content_type: 'image/png', data: bytes.toString('base64') })
const ok = outputs => ({ status: 'succeeded', outputs })
const ARM = 'arm = forge.skill("forge2-minimal")\n'

test('the example of the design: a failed pick stops the code, every call is recorded, the shown image comes back', async t => {
  const { operations, gateway, home } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ image: wire(PNG) }) },
    'perception.locate': { semantics: 'query', result: ok({ id: 'obj-1' }) },
    'manipulation.pick': {
      semantics: 'action',
      result: { status: 'failed', error: { code: 'GRASP_SLIPPED_OR_EMPTY', message: 'gripper closed on nothing', retryable: true } },
    },
    'manipulation.place': { semantics: 'action' },
  })
  const code = [
    'arm = forge.skill("forge2-minimal")',
    'view = arm.camera.look(camera="top")',
    'show(view["image"])',
    'target = arm.perception.locate(prompt="乐事薯片")',
    'r = arm.manipulation.pick(target=target["id"])',
    'if r["held"]:',
    '    arm.manipulation.place(xyz=[0.30, 0.10, 0.02])',
  ].join('\n')

  const result = await operations.codeRun('s', code)

  assert.equal(result.ok, false)
  assert.equal(result.error, [
    'Traceback (cell 1):',
    '  line 5: r = arm.manipulation.pick(target=target["id"])',
    'ToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (forge2-minimal manipulation.pick)',
  ].join('\n'))
  assert.deepEqual(result.calls.map(call => [call.skill, call.tool, call.status]), [
    ['forge2-minimal', 'camera.look', 'succeeded'],
    ['forge2-minimal', 'perception.locate', 'succeeded'],
    ['forge2-minimal', 'manipulation.pick', 'failed'],
  ])
  assert.equal(result.calls[2].retryable, true)
  assert.equal(result.calls[2].invocationId, 'inv-1')
  assert.deepEqual(result.calls[2].arguments, { target: 'obj-1' })
  assert.deepEqual(result.images.map(image => [image.name, image.contentType, Buffer.from(image.data)]), [
    ['forge2-minimal camera.look image', 'image/png', PNG],
  ])
  assert.equal(gateway.seen.includes('POST /tools/manipulation.place:invoke'), false)
  await eventLog(home, '"tool":"manipulation.pick"')
  const log = await eventLog(home, '"event":"code.run"')
  const codeRunLine = log.split('\n').find(line => line.includes('"event":"code.run"'))
  assert.ok(codeRunLine !== undefined)
  assert.equal(codeRunLine.includes('乐事薯片'), false)
})

test('an action returns its outputs, and status fields inside them are left to the code', async t => {
  const { operations } = await setupCode(t, {
    'gripper.set': {
      semantics: 'action',
      result: ok({ reached_goal: false, error_code: 'EXECUTION_TIMED_OUT' }),
    },
  })
  const result = await operations.codeRun('s', `${ARM}print(arm.gripper.set())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'reached_goal': False, 'error_code': 'EXECUTION_TIMED_OUT'}\n")
  assert.equal(result.calls[0].status, 'succeeded')
})

test('a call the gateway refuses is a ToolError with the gateway own error, whatever the status code', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', http: 400 },
    'base.turn': {
      semantics: 'action',
      http: 503,
      error: { code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true },
    },
  })
  const result = await operations.codeRun('s', `${ARM}for name in ["base.move", "base.turn"]:
  try:
    arm.call(name)
  except ToolError as e:
    print(type(e).__name__, e.code, e.retryable)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'ToolError REFUSED False\nToolError FORGE_TOOL_GATEWAY_BUSY True\n')
  assert.deepEqual(result.calls.map(call => [call.status, call.code]), [
    ['failed', 'REFUSED'],
    ['failed', 'FORGE_TOOL_GATEWAY_BUSY'],
  ])
})

test('a failure the code catches is still in the call record', async t => {
  const { operations } = await setupCode(t, {
    'manipulation.pick': {
      semantics: 'action',
      result: { status: 'failed', error: { code: 'TARGET_NOT_FOUND', message: 'no such target' } },
    },
  })
  const result = await operations.codeRun('s', `${ARM}try:
  arm.manipulation.pick()
except ToolError:
  pass`)
  assert.equal(result.ok, true)
  assert.deepEqual(result.calls.map(call => [call.tool, call.status, call.code]), [
    ['manipulation.pick', 'failed', 'TARGET_NOT_FOUND'],
  ])
})

test('a Forge 1 skill is not listed and its handle is refused', async t => {
  const { operations } = await setupCode(t, {}, { forgeVersion: '1' })
  const listed = await operations.codeRun('s', 'forge.skills()')
  assert.equal(listed.output, '[]\n')
  const refused = await operations.codeRun('s', 'forge.skill("forge2-minimal")')
  assert.equal(refused.ok, false)
  assert.ok(refused.error.includes('ToolError: FORGE_CODE_FORGE_VERSION: '), refused.error)
})

test('a skill restarted after forge.skill() makes the old handle ask for a new one', async t => {
  const { operations, gateway, runtime } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 1 }) },
  })
  const first = await operations.codeRun('s', ARM)
  assert.equal(first.ok, true)
  runtime.startedAt = '2026-12-18T00:00:00.000Z'
  const second = await operations.codeRun('s', `try:
  arm.camera.look()
except ToolError as e:
  print(e.code)`)
  assert.equal(second.ok, true)
  assert.equal(second.output, 'FORGE_CODE_STALE_HANDLE\n')
  assert.equal(gateway.seen.some(entry => entry.includes(':invoke')), false)
  const third = await operations.codeRun('s', `${ARM}arm.camera.look()`)
  assert.equal(third.ok, true)
  assert.equal(gateway.seen.includes('POST /tools/camera/look:invoke'), true)
})

test('a tool the skill does not have is refused without asking the gateway and listed in the call record', async t => {
  const { operations, gateway } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 1 }) },
  })
  const result = await operations.codeRun('s', `${ARM}try:
  arm.camera.lok()
except ToolError as e:
  print(e.code)
try:
  arm.start("motion.fly")
except ToolError as e:
  print(e.code)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'FORGE_CODE_UNKNOWN_TOOL\nFORGE_CODE_UNKNOWN_TOOL\n')
  assert.deepEqual(result.calls.map(call => [call.tool, call.status, call.code]), [
    ['camera.lok', 'failed', 'FORGE_CODE_UNKNOWN_TOOL'],
    ['motion.fly', 'failed', 'FORGE_CODE_UNKNOWN_TOOL'],
  ])
  assert.equal(gateway.seen.some(entry => entry.includes(':invoke')), false)
  const uncaught = await operations.codeRun('s', 'arm.motion.fly()')
  assert.ok(uncaught.error.includes("ToolError: FORGE_CODE_UNKNOWN_TOOL: forge2-minimal has no tool 'motion.fly'"), uncaught.error)
})

test('a handle made before a restart stays stale after a new handle is made', async t => {
  const { operations, gateway, runtime } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 1 }) },
  })
  await operations.codeRun('s', 'old = forge.skill("forge2-minimal")')
  runtime.startedAt = '2026-12-18T00:00:00.000Z'
  await operations.codeRun('s', 'new = forge.skill("forge2-minimal")')
  const result = await operations.codeRun('s', `try:
  old.camera.look()
except ToolError as e:
  print(e.code)
print(new.camera.look())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "FORGE_CODE_STALE_HANDLE\n{'n': 1}\n")
  assert.equal(gateway.seen.filter(entry => entry === 'POST /tools/camera/look:invoke').length, 1)
})

test('a skill stopped between two runs makes the old handle fail in a way the code can catch', async t => {
  const { operations, runtime } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({}) },
  })
  const first = await operations.codeRun('s', `${ARM}forge.skills()`)
  assert.equal(first.output, "['forge2-minimal']\n")
  runtime.status = 'stopped'
  const second = await operations.codeRun('s', `try:
  arm.camera.look()
except ToolError as e:
  print(e.code)`)
  assert.equal(second.ok, true)
  assert.equal(second.output, 'FORGE_RUNTIME_STALE\n')
  assert.equal(second.calls[0].code, 'FORGE_RUNTIME_STALE')
})

test('the time limit cancels the action that is running and records how it ended', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  const result = await operations.codeRun('s', `${ARM}arm.base.move()`, { timeoutMs: 300 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.equal(result.ended, false)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.equal(result.calls[0].status, 'stopped')
  assert.equal(result.calls[0].cancelRequested, true)
})

test('a stop abandons a running query', async t => {
  const { operations } = await setupCode(t, {
    'perception.locate': { semantics: 'query', durationMs: 5000 },
  })
  const result = await operations.codeRun('s', `${ARM}arm.perception.locate()`, { timeoutMs: 300 })
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.ok(result.elapsedMs < 2000, `expected the run to end quickly, took ${result.elapsedMs}ms`)
  assert.equal(result.calls[0].status, 'stopped')
  assert.equal(result.calls[0].cancelRequested, true)
})

test('without an event stream the call waits by polling until the action ends', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', events: false, durationMs: 300, result: ok({ arrived: true }) },
  })
  const result = await operations.codeRun('s', `${ARM}print(arm.base.move())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'arrived': True}\n")
})

test('a query from forge_code has no client time limit, sends no timeout_ms and does not fetch the tool list again', async t => {
  const { operations, gateway } = await setupCode(t, {
    'camera.look': { semantics: 'query', durationMs: 300, result: ok({ n: 1 }) },
  }, {}, { callTimeoutMs: 100 })
  const result = await operations.codeRun('s', `${ARM}arm.camera.look(); arm.camera.look()`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'n': 1}\n")
  assert.equal(gateway.seen.filter(entry => entry === 'GET /tools').length, 1)
  const body = gateway.bodies['POST /tools/camera/look:invoke']
  assert.ok(body !== undefined)
  assert.equal('timeout_ms' in body, false)
})

test('each conversation has its own variables and reset, and they do not wait for each other', async t => {
  const { operations } = await setupCode(t, {})
  await operations.codeRun('a', 'x = 1')
  const missing = await operations.codeRun('b', 'x')
  assert.equal(missing.ok, false)
  assert.match(missing.error, /NameError/)
  const kept = await operations.codeRun('a', 'x')
  assert.equal(kept.output, '1\n')
  await operations.codeRun('b', 'y = 2')
  await operations.codeRun('b', '1', { reset: true })
  const after = await operations.codeRun('a', 'x')
  assert.equal(after.output, '1\n')
  const gone = await operations.codeRun('b', 'y')
  assert.equal(gone.ok, false)
  assert.match(gone.error, /NameError/)

  const slow = operations.codeRun('a', 'import time\ntime.sleep(0.5)')
  await new Promise(resolve => setTimeout(resolve, 100))
  const started = Date.now()
  const other = await operations.codeRun('b', '1 + 1')
  const elapsed = Date.now() - started
  assert.equal(other.output, '2\n')
  assert.ok(elapsed < 400, `expected b to finish while a sleeps, took ${elapsed}ms`)
  const slowResult = await slow
  assert.equal(slowResult.ok, true)
})

test('codeDispose ends one conversation, or all of them', async t => {
  const { operations } = await setupCode(t, {})
  const pidOf = async session => Number((await operations.codeRun(session, 'import os; os.getpid()')).output.trim())
  const alive = pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const a = await pidOf('a')
  const b = await pidOf('b')
  assert.ok(Number.isInteger(a) && a > 0)
  assert.ok(Number.isInteger(b) && b > 0)
  assert.equal(alive(a), true)
  assert.equal(alive(b), true)
  await operations.codeDispose('a')
  assert.equal(alive(a), false)
  assert.equal(alive(b), true)
  await operations.codeDispose()
  assert.equal(alive(b), false)
})

test('images in arguments are only summarised in the call record', async t => {
  const { operations } = await setupCode(t, {
    'motion.move': { semantics: 'query', result: ok({}) },
  })
  const result = await operations.codeRun(
    's',
    `${ARM}arm.motion.move(mask=Image("image/png", bytes.fromhex("${PNG.toString('hex')}")))`,
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.calls[0].arguments, { mask: 'Image(image/png, 8 bytes)' })
})
