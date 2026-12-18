import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

import { ForgeError } from '../packages/core/lib/index.js'

register('../scripts/support/stub-loader.mjs', import.meta.url)
const { registerForgeTools } = await import('../packages/skill/lib/tools.js')
const { endSessionsWithAgents, formatCodeResult } = await import('../packages/skill/lib/code.js')

const RESULT = { ok: true, output: 'hi\n', images: [], variablesLost: false, ended: false, elapsedMs: 5, calls: [] }
const TOP_VIEW = { name: 'top view', contentType: 'image/jpeg', data: Buffer.from([1, 2, 3, 4]) }

/** A DSH attachment store that names every saved image after its input. */
const STORE = {
  saveImages: async inputs => inputs.map(({ name, mediaType, data }) => ({
    attachmentId: `id-${name}`,
    mediaType,
    bytes: data.length,
    width: 1,
    height: 1,
    name,
  })),
}

/** Register the forge tools against a fake context and return the forge_code definition. */
function forgeCode(codeRun, store = STORE) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool); return () => undefined } },
    get: name => name === 'attachments' ? store ?? undefined : undefined,
  }
  registerForgeTools(ctx, { operations: { codeRun }, roots: [] })
  return tools.get('forge_code')
}

test('forge_code runs the code in the session of its conversation, with reset, time limit and signal', async () => {
  const calls = []
  const tool = forgeCode(async (...args) => { calls.push(args); return RESULT })
  const signal = new AbortController().signal

  const value = await tool.execute(
    { code: 'print("hi")', reset: true, timeout_ms: 1000 },
    { callId: 'c1', agent: { id: 's1' }, signal },
  )
  assert.deepEqual(calls, [['s1', 'print("hi")', { reset: true, timeoutMs: 1000, signal }]])
  assert.deepEqual(tool.output.render({ code: 'print("hi")' }, value), [{ type: 'text', text: 'hi' }])

  await tool.execute({ code: 'print("hi")' }, { callId: 'c2', signal })
  assert.deepEqual(calls[1], ['default', 'print("hi")', { reset: false, signal }])
  assert.equal(tool.timeoutMs, undefined)
})

test('shown images follow the text as image blocks and are listed in it', async () => {
  const tool = forgeCode(async () => ({ ...RESULT, images: [TOP_VIEW] }))
  const value = await tool.execute(
    { code: 'show(img)' },
    { callId: 'c1', agent: { id: 's1' }, signal: new AbortController().signal },
  )
  const content = tool.output.render({ code: 'show(img)' }, value)

  assert.deepEqual(content.map(block => block.type), ['text', 'image'])
  assert.equal(content[0].text, 'hi\n[images] 1: top view')
  assert.equal(content[1].attachment.attachmentId, 'id-top view')
})

test('the rest of the result is still returned, with the reason, when there is no attachment store', async () => {
  const tool = forgeCode(async () => ({ ...RESULT, images: [TOP_VIEW] }), null)
  const value = await tool.execute({ code: 'show(img)' }, { callId: 'c1', agent: { id: 's1' } })

  assert.deepEqual(tool.output.render({ code: 'show(img)' }, value), [
    { type: 'text', text: 'hi\n[images not shown: no attachment store is available]' },
  ])
  assert.equal(value.ok, true)
  assert.equal(value.images, undefined)
})

test('the rest of the result is still returned, with the reason, when the store refuses them', async () => {
  const tool = forgeCode(
    async () => ({ ...RESULT, images: [TOP_VIEW] }),
    { saveImages: async () => { throw new Error('Image batch exceeds the limit.') } },
  )
  const value = await tool.execute({ code: 'show(img)' }, { callId: 'c1', agent: { id: 's1' } })

  assert.deepEqual(tool.output.render({ code: 'show(img)' }, value), [
    { type: 'text', text: 'hi\n[images not shown: Image batch exceeds the limit.]' },
  ])
})

test('a session that cannot start is a result, not a thrown error', async () => {
  const tool = forgeCode(async () => {
    throw new ForgeError('FORGE_CODE_ENV_MISSING', 'no uv or Python interpreter found')
  })
  const value = await tool.execute({ code: 'print(1)' }, { callId: 'c1', agent: { id: 's1' } })

  assert.equal(value.ok, false)
  assert.equal(value.code, 'FORGE_CODE_ENV_MISSING')
  assert.deepEqual(tool.output.render({ code: 'print(1)' }, value), [
    { type: 'text', text: 'FORGE_CODE_ENV_MISSING: no uv or Python interpreter found' },
  ])
})

test('the code is shown on the call card', () => {
  const tool = forgeCode(async () => RESULT)
  assert.deepEqual(tool.presentCall({ code: 'x = 1' }), {
    card: 'generic',
    kind: 'execute',
    title: 'forge_code',
    rawInput: 'x = 1',
  })
})

test('the text of a result: output, error, then one note per thing to know', () => {
  assert.equal(formatCodeResult({ ...RESULT, output: '' }), '(no output)')
  assert.equal(
    formatCodeResult({ ...RESULT, interrupted: 'aborted' }),
    'hi\n[stopped: the call was cancelled]',
  )
  assert.equal(
    formatCodeResult({
      ...RESULT,
      ok: false,
      error: 'ValueError: boom',
      interrupted: 'timeout',
      ended: true,
      variablesLost: true,
    }),
    [
      'hi',
      'ValueError: boom',
      '[stopped: the time limit was reached]',
      '[the Python session ended; its variables are gone]',
      '[the Python session was restarted before this code; earlier variables are gone]',
    ].join('\n'),
  )
})

test('output written after the previous code ended comes first, under its own heading', () => {
  assert.equal(
    formatCodeResult({ ...RESULT, lateOutput: 'late line\n' }),
    '[written after the previous code ended]\nlate line\n[written by this code]\nhi',
  )
  assert.equal(
    formatCodeResult({ ...RESULT, output: '', lateOutput: 'late line\n' }),
    '[written after the previous code ended]\nlate line',
  )
})

const CALLS = [
  {
    skill: 'dual-arm',
    tool: 'camera.look',
    arguments: { camera: 'top' },
    elapsedMs: 85,
    status: 'succeeded',
  },
  {
    skill: 'dual-arm',
    tool: 'manipulation.pick',
    arguments: { target: 'obj-1' },
    elapsedMs: 2310,
    status: 'failed',
    code: 'GRASP_SLIPPED_OR_EMPTY',
    message: 'gripper closed on nothing',
    retryable: true,
    details: { width: 0 },
    invocationId: 'inv-7',
  },
  {
    skill: 'dual-arm',
    tool: 'motion.home',
    arguments: {},
    elapsedMs: 5004,
    status: 'unknown',
    message: 'cancellation of inv-8 was not confirmed',
    invocationId: 'inv-8',
    cancelRequested: true,
  },
  {
    skill: 'dual-arm',
    tool: 'motion.move_pose',
    arguments: { arm: 'left' },
    elapsedMs: 3000,
    status: 'succeeded',
    invocationId: 'inv-5',
    startedEarlier: true,
  },
  {
    skill: 'dual-arm',
    tool: 'base.patrol',
    arguments: { loop: true },
    elapsedMs: 1200,
    status: 'running',
    invocationId: 'inv-9',
  },
]

test('the call record is listed when a call did not succeed or is still running', () => {
  assert.equal(
    formatCodeResult({ ...RESULT, output: '', calls: CALLS }),
    [
      '[calls]',
      '1. dual-arm camera.look succeeded 85 ms args {"camera":"top"}',
      '2. dual-arm manipulation.pick failed 2310 ms invocation inv-7 args {"target":"obj-1"}',
      '   error GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] details {"width":0}',
      '3. dual-arm motion.home unknown 5004 ms invocation inv-8 cancel requested args {}',
      '   error cancellation of inv-8 was not confirmed',
      '4. dual-arm motion.move_pose succeeded 3000 ms invocation inv-5 started earlier args {"arm":"left"}',
      '5. dual-arm base.patrol running 1200 ms invocation inv-9 args {"loop":true}',
    ].join('\n'),
  )

  assert.equal(formatCodeResult({ ...RESULT, calls: [CALLS[0]] }), 'hi')
  assert.equal(
    formatCodeResult({ ...RESULT, calls: [CALLS[4]] }),
    'hi\n[calls]\n1. dual-arm base.patrol running 1200 ms invocation inv-9 args {"loop":true}',
  )
  assert.equal(
    formatCodeResult({ ...RESULT, interrupted: 'aborted', calls: [CALLS[0]] }),
    'hi\n[stopped: the call was cancelled]\n[calls]\n1. dual-arm camera.look succeeded 85 ms args {"camera":"top"}',
  )
  assert.equal(
    formatCodeResult({ ...RESULT, calls: [{ ...CALLS[0], cancelRequested: true }] }),
    'hi\n[calls]\n1. dual-arm camera.look succeeded 85 ms cancel requested args {"camera":"top"}',
  )
})

test('finalizeContent puts the result back when DSH aborted the call, and leaves other results alone', async () => {
  const tool = forgeCode(async () => ({
    ...RESULT,
    ok: false,
    output: '',
    error: '<error>',
    interrupted: 'aborted',
  }))
  const exec = { callId: 'c1', agent: { id: 's1' }, signal: AbortSignal.abort() }
  const value = await tool.execute({ code: 'x' }, exec)
  const content = [{ type: 'text', text: '<error>\n[stopped: the call was cancelled]' }]
  assert.deepEqual(tool.output.render({ code: 'x' }, value), content)

  const aborted = { content: [], error: { message: 'aborted', info: { code: 'ABORTED' } } }
  assert.equal(tool.finalizeContent({ ...exec, agent: { id: 's2' } }, aborted), undefined)
  assert.deepEqual(tool.finalizeContent(exec, aborted), content)

  await tool.execute({ code: 'y' }, { ...exec, callId: 'c2' })
  assert.equal(tool.finalizeContent({ ...exec, callId: 'c2' }, { content: [], isError: false }), undefined)
})

test('ending a conversation ends its Python session', () => {
  const listeners = new Map()
  const disposed = []
  const ctx = {
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => { listeners.delete(name) }
    },
  }

  const stop = endSessionsWithAgents(ctx, { codeDispose: async session => { disposed.push(session) } })
  listeners.get('agent/disposed')({ agent: { id: 's1' } })
  assert.deepEqual(disposed, ['s1'])

  stop()
  assert.equal(listeners.has('agent/disposed'), false)
})
