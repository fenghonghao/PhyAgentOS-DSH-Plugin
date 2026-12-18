import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

test('variables, functions and imports stay between cells', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('import math')
  await kernel.run('x = 41')
  await kernel.run('def inc(v):\n  return v + 1')
  const result = await kernel.run('inc(x) + math.floor(0.5)')
  assert.equal(result.ok, true)
  assert.equal(result.output, '42\n')
  assert.equal(result.variablesLost, false)
  assert.equal(result.ended, false)
})

test('the output is what the code printed, then the value of a final expression', async t => {
  const { kernel } = await startKernel(t)
  const printed = await kernel.run('print("a")\n"b"')
  assert.equal(printed.output, "a\n'b'\n")
  const none = await kernel.run('None')
  assert.equal(none.output, '')
  const assignment = await kernel.run('x = 1')
  assert.equal(assignment.output, '')
})

test('the code runs as __main__: a main guard runs and its classes can be pickled', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import pickle

class Pose:
  pass

if __name__ == "__main__":
  pose = pickle.loads(pickle.dumps(Pose()))
  print(type(pose).__name__)
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'Pose\n')
})

test('the code can import a module it wrote in the working directory', async t => {
  const { kernel, cwd } = await startKernel(t)
  await writeFile(join(cwd, 'helper.py'), 'VALUE = 7\n')
  const result = await kernel.run('import helper\nhelper.VALUE')
  assert.equal(result.ok, true)
  assert.equal(result.output, '7\n')
})

test('an exception stops the cell and names only the lines of the cell', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run('print("before")\n1 / 0\nprint("after")')
  assert.equal(first.ok, false)
  assert.equal(first.output, 'before\n')
  assert.equal(first.error, 'Traceback (cell 1):\n  line 2: 1 / 0\nZeroDivisionError: division by zero')
  await kernel.run('def half(v):\n  return v / 0')
  const third = await kernel.run('half(1)')
  assert.equal(third.ok, false)
  assert.equal(third.error, 'Traceback (cell 3):\n  line 1: half(1)\n  cell 2 line 2: return v / 0\nZeroDivisionError: division by zero')
})

test('a syntax error runs nothing', async t => {
  const { kernel } = await startKernel(t)
  const bad = await kernel.run('y = 1\nif:')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /SyntaxError/)
  const after = await kernel.run('y')
  assert.equal(after.ok, false)
  assert.match(after.error, /NameError/)
})

test('sys.exit() ends the cell, not the session', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('import sys')
  await kernel.run('k = 7')
  const exited = await kernel.run('sys.exit(3)')
  assert.match(exited.error, /SystemExit: 3/)
  const after = await kernel.run('k')
  assert.equal(after.output, '7\n')
})

test('output of child processes, of C code and of writes to the descriptors belongs to the result, in order', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import ctypes, os, subprocess, sys
print("one")
subprocess.run([sys.executable, "-c", "print('two')"], check=True)
os.write(1, b"three\\n")
print("four", file=sys.stderr)
_ = ctypes.CDLL(None).printf(b"five\\n")
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'one\ntwo\nthree\nfour\nfive\n')
})

test('a child process that writes to /dev/stdout does not wipe what came before', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import subprocess
print("one")
subprocess.run("echo two > /dev/stdout", shell=True, check=True)
print("three")
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'one\ntwo\nthree\n')
})

test('non-ASCII text and megabytes of output arrive whole', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('print("乐事薯片")\nprint("x" * 5_000_000)')
  assert.equal(result.ok, true)
  assert.ok(result.output.startsWith('乐事薯片\nxxx'))
  assert.equal(result.output.length, 5_000_006)
})

test('output written after a cell has ended comes with the next cell, apart from its own output', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run(`import sys, threading, time
def late():
    time.sleep(0.2)
    print("late line")
    raise RuntimeError("thread failed")
threading.Thread(target=late).start()
print("first")`)
  assert.equal(first.output, 'first\n')
  assert.equal(first.lateOutput, undefined)
  await new Promise(resolve => setTimeout(resolve, 600))
  const second = await kernel.run('print("second")')
  assert.equal(second.output, 'second\n')
  assert.match(second.lateOutput, /^late line\n/)
  assert.match(second.lateOutput, /RuntimeError: thread failed/)
  const third = await kernel.run('print("third")')
  assert.equal(third.lateOutput, undefined)
})

test('output written after the last cell survives a reset and an empty run returns it', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run(`import threading, time
threading.Thread(target=lambda: (time.sleep(0.2), print("late line"))).start()`)
  await new Promise(resolve => setTimeout(resolve, 600))
  const reset = await kernel.run('', { reset: true })
  assert.equal(reset.output, '')
  assert.equal(reset.lateOutput, 'late line\n')
})

test('reset starts a new session and is not reported as a loss', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('z = 1')
  const reset = await kernel.run('z', { reset: true })
  assert.equal(reset.ok, false)
  assert.match(reset.error, /NameError/)
  assert.equal(reset.variablesLost, false)
  const emptyReset = await kernel.run('', { reset: true })
  assert.equal(emptyReset.ok, true)
  assert.equal(emptyReset.output, '')
  const empty = await kernel.run('')
  assert.equal(empty.ok, true)
  assert.equal(empty.output, '')
})

test('a stop interrupts a busy loop with KeyboardInterrupt and the session lives on', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('q = 5')
  const result = await kernel.run('while True: pass', { signal: AbortSignal.timeout(300) })
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'aborted')
  assert.match(result.error, /^Traceback \(cell 2\):\n  line [12]: .+\nKeyboardInterrupt$/)
  assert.equal(result.ended, false)
  const after = await kernel.run('q')
  assert.equal(after.output, '5\n')
})

test('a time limit interrupts the code, even one reached before the code has started', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import time\nwhile True:\n  time.sleep(0.01)', { timeoutMs: 1 })
  assert.equal(result.interrupted, 'timeout')
  assert.match(result.error, /KeyboardInterrupt$/)
  assert.equal(result.ended, false)
  assert.ok(result.elapsedMs < 2000)
})

test('a time limit larger than a timer can hold is no limit', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import time\ntime.sleep(0.2)\n"finished"', { timeoutMs: 1e13 })
  assert.equal(result.ok, true)
  assert.equal(result.output, "'finished'\n")
  assert.equal(result.interrupted, undefined)
})

test('the code can catch the KeyboardInterrupt of a stop and finish', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import time\ntry:\n  time.sleep(30)\nexcept KeyboardInterrupt:\n  print("caught")', { timeoutMs: 200 })
  assert.equal(result.ok, true)
  assert.equal(result.output, 'caught\n')
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.ended, false)
})

test('a session that ignores the interrupt is ended and the next run says the variables are gone', async t => {
  const { kernel } = await startKernel(t)
  kernel.graceMs = 300
  const killed = await kernel.run('import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True:\n  time.sleep(0.01)', { timeoutMs: 200 })
  assert.equal(killed.ok, false)
  assert.equal(killed.ended, true)
  assert.equal(killed.interrupted, 'timeout')
  assert.match(killed.error, /did not stop/)
  const next = await kernel.run('1')
  assert.equal(next.variablesLost, true)
  const after = await kernel.run('2')
  assert.equal(after.variablesLost, false)
})

test('a session that dies during a cell keeps the output so far, returns and is restarted', async t => {
  const { kernel } = await startKernel(t)
  const died = await kernel.run('import os\nprint("before")\nprint("tail", end="")\nos._exit(3)')
  assert.equal(died.ok, false)
  assert.equal(died.ended, true)
  assert.equal(died.output, 'before\ntail')
  assert.match(died.error, /exited \(code 3\)/)
  const next = await kernel.run('2')
  assert.equal(next.output, '2\n')
  assert.equal(next.variablesLost, true)
})

test('a descendant that keeps the output open does not hold up a crashed session', async t => {
  const { kernel } = await startKernel(t)
  const start = Date.now()
  const result = await kernel.run('import os, subprocess\nsubprocess.Popen(["sleep", "30"])\nos._exit(4)')
  assert.ok(Date.now() - start < 3000)
  assert.equal(result.ended, true)
  assert.match(result.error, /exited \(code 4\)/)
})

test('cells from concurrent callers run one at a time, in order', async t => {
  const { kernel } = await startKernel(t)
  const first = kernel.run('import time\ntime.sleep(0.3)\norder = ["a"]')
  const second = kernel.run('order.append("b")\nprint(order)')
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(b.output, "['a', 'b']\n")
})

test('a queued cell whose signal is already aborted does not run', async t => {
  const { kernel } = await startKernel(t)
  const first = kernel.run('import time\ntime.sleep(0.3)\nran = []')
  const controller = new AbortController()
  controller.abort()
  const second = kernel.run('ran.append(1)', { signal: controller.signal })
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ok, true)
  assert.equal(b.ok, false)
  assert.equal(b.interrupted, 'aborted')
  const after = await kernel.run('ran')
  assert.equal(after.output, '[]\n')
})

test('dispose stops the running cell and ends the process', async t => {
  const { kernel } = await startKernel(t)
  const identified = await kernel.run('import os\nprint(os.getpid())')
  const pid = Number(identified.output.trim())
  const running = kernel.run('import time\ntime.sleep(30)')
  await new Promise(resolve => setTimeout(resolve, 200))
  await kernel.dispose()
  const result = await running
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'aborted')
  assert.throws(() => process.kill(pid, 0))
})
