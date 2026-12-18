import assert from 'node:assert/strict'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const SPECS = [
  {
    tool_id: 'motion.move_pose',
    semantics: 'action',
    description: 'Move one arm. Long text that is not shown.',
    input_schema: {
      type: 'object',
      required: ['arm'],
      properties: {
        arm: { type: 'string', enum: ['left', 'right'] },
        xyz: { type: 'array', items: { type: 'number' } },
        speed: { anyOf: [{ type: 'number' }, { type: 'null' }], default: 0.1, description: 'm/s' },
        frame: { $ref: '#/$defs/Frame' },
      },
      $defs: { Frame: { type: 'string', enum: ['base', 'tool'] } },
    },
  },
  { tool_id: 'motion.home', semantics: 'action', description: 'Go home.', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'camera.look', semantics: 'query', description: 'Take a picture.', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'manipulation.pick', semantics: 'action' },
  { tool_id: 'weird-id', semantics: 'query' },
]
const MOVE_POSE = "motion.move_pose(arm: 'left'|'right', xyz?: list[float], speed: float = 0.1, frame?: 'base'|'tool')"
const ARM = 'arm = forge.skill("dual-arm")\n'

const LISTING_A = `dual-arm (5 tools)
  camera.look()  query  Take a picture.
  manipulation.pick(...)  action
  motion.home()  action  Go home.
  ${MOVE_POSE}  action  Move one arm.
  weird-id(...)  query
`
const LISTING_B = `${MOVE_POSE}  action
Move one arm. Long text that is not shown.
  arm (required): 'left'|'right'
  xyz: list[float]
  speed: float = 0.1  m/s
  frame: 'base'|'tool'
`
const LISTING_C = `dual-arm motion (2 tools)
  motion.home()  action  Go home.
  ${MOVE_POSE}  action  Move one arm.
`

function host(replies = {}) {
  const calls = []
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      calls.push(params)
      const reply = replies[params.tool]
      if (typeof reply === 'function') return reply(params, signal)
      return reply ?? { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  return { dispatch, toolCalls: () => calls }
}

function failed(kind, code, message, more = {}) {
  return {
    ok: false,
    error: {
      kind,
      ...(code === undefined ? {} : { code }),
      message,
      skill: 'dual-arm',
      tool: 'manipulation.pick',
      ...more,
    },
  }
}

function untilStopped(reply) {
  return (method, params, signal) => {
    if (method === 'skills') return Promise.resolve({ ok: true, value: ['dual-arm'] })
    if (method === 'tools') return Promise.resolve({ ok: true, value: { started_at: 'test', tools: SPECS } })
    if (method !== 'tool') return Promise.reject(new Error(`unexpected method ${method}`))
    return new Promise(resolve => {
      const done = () => resolve(reply)
      if (signal.aborted) done()
      else signal.addEventListener('abort', done, { once: true })
    })
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('forge.skills() lists the running skills', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run('forge.skills()')
  assert.equal(result.ok, true)
  assert.equal(result.output, "['dual-arm']\n")
})

test('a tool id is an attribute path and keyword arguments are its arguments', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.motion.move_pose(arm="left", xyz=[0.3, 0.1, 0.2])`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'done': True}\n")
  assert.deepEqual(h.toolCalls(), [{
    skill: 'dual-arm',
    tool: 'motion.move_pose',
    semantics: 'action',
    started_at: 'test',
    arguments: { arm: 'left', xyz: [0.3, 0.1, 0.2] },
  }])
})

test('call() takes any tool id, and a dict for keys that are not Python names', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.call("weird-id", {"from": 1}, to=2)`)
  assert.equal(result.ok, true)
  assert.deepEqual(h.toolCalls()[0].arguments, { from: 1, to: 2 })
})

test('a tool the skill does not have is refused without asking the gateway', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.motion.fly()`)
  assert.equal(result.ok, false)
  assert.ok(result.error.includes("ToolError: FORGE_CODE_UNKNOWN_TOOL: dual-arm has no tool 'motion.fly'"))
  assert.deepEqual(h.toolCalls(), [])
})

test('array-like arguments become lists; NaN and other values JSON cannot carry are errors of the cell', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const first = await kernel.run(`${ARM}class Array:
  def tolist(self):
    return [1.5, 2.5]
arm.motion.move_pose(arm="left", xyz=Array())`)
  assert.equal(first.ok, true)
  assert.deepEqual(h.toolCalls(), [{
    skill: 'dual-arm',
    tool: 'motion.move_pose',
    semantics: 'action',
    started_at: 'test',
    arguments: { arm: 'left', xyz: [1.5, 2.5] },
  }])
  const badObject = await kernel.run('arm.motion.move_pose(arm=object())')
  assert.equal(badObject.ok, false)
  assert.match(badObject.error, /TypeError/)
  assert.equal(h.toolCalls().length, 1)
  const nan = await kernel.run('arm.motion.move_pose(arm="left", xyz=[float("nan")])')
  assert.equal(nan.ok, false)
  assert.match(nan.error, /ValueError/)
  assert.equal(h.toolCalls().length, 1)
  const after = await kernel.run('1 + 1')
  assert.equal(after.ok, true)
  assert.equal(after.output, '2\n')
})

test('print(handle) lists the tools, help(tool) explains one; types read anyOf, $ref and defaults', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const printed = await kernel.run(`${ARM}print(arm)`)
  assert.equal(printed.ok, true)
  assert.equal(printed.output, LISTING_A)
  const helped = await kernel.run('help(arm.motion.move_pose)')
  assert.equal(helped.ok, true)
  assert.equal(helped.output, LISTING_B)
})

test('a group of tools prints and helps like a handle; names starting with _ are not tools', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const printed = await kernel.run(`${ARM}print(arm.motion)`)
  assert.equal(printed.ok, true)
  assert.equal(printed.output, LISTING_C)
  const helped = await kernel.run('help(arm.motion)')
  assert.equal(helped.ok, true)
  assert.equal(helped.output, LISTING_C)
  const hidden = await kernel.run('[hasattr(arm, "_repr_html_"), hasattr(arm.motion, "_x")]')
  assert.equal(hidden.ok, true)
  assert.equal(hidden.output, '[False, False]\n')
})

test('a failed tool raises ToolError and, uncaught, the rest of the code does not run', async t => {
  const h = host({
    'manipulation.pick': failed('failed', 'GRASP_SLIPPED_OR_EMPTY', 'gripper closed on nothing', {
      retryable: true,
      details: { width: 0 },
      invocationId: 'inv-3',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.manipulation.pick()\narm.camera.look()`)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'Traceback (cell 1):\n  line 2: arm.manipulation.pick()\nToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (dual-arm manipulation.pick)')
  assert.deepEqual(h.toolCalls().map(call => call.tool), ['manipulation.pick'])
  const caught = await kernel.run(`try:
  arm.manipulation.pick()
except ToolError as e:
  print(e.code, e.retryable, e.details, e.skill, e.tool, e.invocation_id)`)
  assert.equal(caught.ok, true)
  assert.equal(caught.output, "GRASP_SLIPPED_OR_EMPTY True {'width': 0} dual-arm manipulation.pick inv-3\n")
})

test('OutcomeUnknown is a ToolError that "except Exception" catches', async t => {
  const h = host({
    'manipulation.pick': failed('unknown', 'OUTCOME_UNKNOWN', 'the action did not finish', {
      retryable: true,
      invocationId: 'inv-9',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
except Exception as e:
  caught = e
print(type(caught).__name__, isinstance(caught, ToolError), caught.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'OutcomeUnknown True inv-9\n')
  const retryable = await kernel.run('caught.retryable')
  assert.equal(retryable.output, 'False\n')
})

test('ToolStopped is a ToolError that "except Exception" catches', async t => {
  const h = host({
    'manipulation.pick': failed('stopped', undefined, 'the action was stopped', {
      invocationId: 'inv-9',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
except Exception as e:
  caught = e
print(type(caught).__name__, isinstance(caught, ToolError), caught.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'ToolStopped True inv-9\n')
  const retryable = await kernel.run('caught.retryable')
  assert.equal(retryable.output, 'False\n')
})

test('threads of the code call tools one at a time', async t => {
  let inFlight = 0
  let maxInFlight = 0
  let count = 0
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      count += 1
      await delay(50)
      inFlight -= 1
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}import threading
results = []
def work():
  results.append(arm.camera.look()["done"])
threads = [threading.Thread(target=work) for _ in range(3)]
for thread in threads:
  thread.start()
for thread in threads:
  thread.join()
print(results)`)
  assert.equal(result.ok, true)
  assert.equal(count, 3)
  assert.equal(maxInFlight, 1)
})

test('the code is not over while a call started by one of its threads is running', async t => {
  let finished = false
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      await delay(300)
      finished = true
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}import threading, time
thread = threading.Thread(target=arm.camera.look)
thread.start()
time.sleep(0.1)`)
  assert.equal(result.ok, true)
  assert.equal(finished, true)
})

test('a stop reaches the pending call, the code gets KeyboardInterrupt, and calls made afterwards still go out', async t => {
  const seen = []
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      seen.push([params.tool, signal.aborted])
      if (params.tool === 'manipulation.pick') return pick(method, params, signal)
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
finally:
  arm.camera.look()`, { timeoutMs: 200 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.deepEqual(seen, [['manipulation.pick', false], ['camera.look', false]])
})

test('a call that reaches the host after a stop without the stop mark is not sent', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`import signal, time
arm = forge.skill("dual-arm")
signal.signal(signal.SIGINT, signal.SIG_IGN)
time.sleep(0.4)
arm.camera.look()`, { timeoutMs: 200 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /line 5: arm\.camera\.look\(\)\nKeyboardInterrupt$/)
  assert.deepEqual(h.toolCalls(), [])
  assert.equal(result.ended, false)
})

test('a stop while a thread of the code waits for a tool also interrupts the main thread', async t => {
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') return pick(method, params, signal)
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import threading, time
arm = forge.skill("dual-arm")
def work():
  try:
    arm.manipulation.pick()
  except KeyboardInterrupt:
    pass
threading.Thread(target=work).start()
time.sleep(30)`, { timeoutMs: 300 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.equal(result.ended, false)
  assert.ok(result.elapsedMs < 3000)
})

test('a call that completes while the code is being stopped still ends the code with KeyboardInterrupt', async t => {
  const { kernel } = await startKernel(t, untilStopped({ ok: true, value: { held: true } }))
  const result = await kernel.run(`${ARM}r = arm.manipulation.pick()
print("after", r)`, { timeoutMs: 200 })
  assert.equal(result.output, '')
  assert.match(result.error, /line 2: r = arm\.manipulation\.pick\(\)\nKeyboardInterrupt$/)
})

test('a session that dies during a call has the call cancelled before the run returns', async t => {
  let aborted = false
  let finished = false
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      await new Promise(resolve => {
        const onAbort = () => {
          aborted = true
          setTimeout(resolve, 100)
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      finished = true
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import os, threading, time
arm = forge.skill("dual-arm")
def die():
  time.sleep(0.2)
  os._exit(7)
threading.Thread(target=die).start()
arm.camera.look()`, { timeoutMs: 5000 })
  assert.equal(result.ended, true)
  assert.match(result.error, /exited \(code 7\)/)
  assert.equal(aborted, true)
  assert.equal(finished, true)
})

test('a session that dies while a large reply is being written to it does not take the host down', async t => {
  const large = 'x'.repeat(64 * 1024 * 1024)
  const dispatch = async (method) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') return { ok: true, value: large }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import os, threading, time
arm = forge.skill("dual-arm")
def die():
  time.sleep(0.05)
  os._exit(9)
threading.Thread(target=die).start()
arm.camera.look()
time.sleep(5)`)
  assert.equal(result.ended, true)
  assert.match(result.error, /exited \(code 9\)/)
  const after = await kernel.run('1')
  assert.equal(after.output, '1\n')
})

test('code that keeps calling tools after a stop is still ended after the grace period', async t => {
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: SPECS } }
    if (method === 'tool') {
      if (params.tool === 'manipulation.pick') return pick(method, params, signal)
      await delay(20)
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  kernel.graceMs = 300
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
finally:
  while True:
    arm.camera.look()`, { timeoutMs: 200 })
  assert.equal(result.ended, true)
  assert.match(result.error, /did not stop/)
})
