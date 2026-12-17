import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ensureCodeVenv } from '../packages/core/lib/index.js'

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'forge-code-venv-'))
  const home = join(root, 'forge')
  return { root, home, venvDir: join(home, 'support', 'code-venv') }
}

/**
 * Fake exec runner that answers `--version` probes and simulates creating a
 * virtual environment by writing `<dir>/bin/python` after a short delay.
 */
function runner({ uv = true, python = true, fail = false, uvFails = false, pythonVersion = 'Python 3.12.3' } = {}) {
  const calls = []
  const exec = async (file, args) => {
    calls.push([file, ...args])
    if (args[0] === '--version') {
      if (file === 'uv') {
        if (!uv) throw new Error('ENOENT: uv not found')
        return { stdout: 'uv 0.12.0\n' }
      }
      if (!python) throw new Error(`ENOENT: ${file} not found`)
      return { stdout: `${pythonVersion}\n` }
    }
    const venvDir = args.at(-1)
    await mkdir(join(venvDir, 'bin'), { recursive: true })
    await writeFile(join(venvDir, 'bin', 'python'), '#!/bin/sh\necho "Python 3.12.3"\n', { mode: 0o755 })
    await new Promise(resolve => setTimeout(resolve, 50))
    if (fail || (uvFails && file === 'uv')) {
      const error = new Error('failed to create virtual environment')
      error.stderr = 'error: no network\n'
      throw error
    }
    return { stdout: '' }
  }
  return { calls, exec }
}

function created(calls) {
  return calls.filter(call => call.includes('venv'))
}

test('with uv the environment is Python 3.12 and has pip', async () => {
  const { home, venvDir } = await workspace()
  const { exec, calls } = runner()

  const python = await ensureCodeVenv({ home, exec })

  assert.equal(python, join(venvDir, 'bin', 'python'))
  assert.deepEqual(calls.at(-1), ['uv', 'venv', '--python', '3.12', '--seed', venvDir])
})

test('without uv the first Python that answers creates it', async () => {
  const { home, venvDir } = await workspace()
  const { exec, calls } = runner({ uv: false })

  const python = await ensureCodeVenv({ home, exec })

  assert.equal(python, join(venvDir, 'bin', 'python'))
  assert.deepEqual(calls.at(-1), ['python3.12', '-m', 'venv', venvDir])
})

test('when uv cannot create it, the venv module of a Python does', async () => {
  const { home, venvDir } = await workspace()
  const { exec, calls } = runner({ uvFails: true })

  const python = await ensureCodeVenv({ home, exec })

  assert.deepEqual(created(calls).map(call => call[0]), ['uv', 'python3.12'])
  assert.equal(python, join(venvDir, 'bin', 'python'))
  assert.equal(existsSync(python), true)
})

test('an existing environment is used as it is', async () => {
  const { home } = await workspace()
  const { exec, calls } = runner()

  const first = await ensureCodeVenv({ home, exec })
  const count = calls.length
  const second = await ensureCodeVenv({ home, exec })

  assert.equal(second, first)
  assert.equal(calls.length, count)
})

test('a half-created environment without the ready mark is created again', async () => {
  const { home, venvDir } = await workspace()
  await mkdir(join(venvDir, 'bin'), { recursive: true })
  await writeFile(join(venvDir, 'bin', 'python'), '#!/bin/sh\necho "Python 3.12.3"\n', { mode: 0o755 })
  const { exec, calls } = runner()

  const python = await ensureCodeVenv({ home, exec })

  assert.equal(python, join(venvDir, 'bin', 'python'))
  assert.equal(created(calls).length, 1)
  assert.equal(existsSync(join(venvDir, '.forge-ready')), true)
})

test('sessions that start at the same time create it once', async () => {
  const { home, venvDir } = await workspace()
  const { exec, calls } = runner()

  const [first, second] = await Promise.all([
    ensureCodeVenv({ home, exec }),
    ensureCodeVenv({ home, exec }),
  ])

  assert.equal(first, join(venvDir, 'bin', 'python'))
  assert.equal(second, first)
  assert.equal(created(calls).length, 1)
})

test('a failed creation leaves nothing behind and says why', async () => {
  const { home, venvDir } = await workspace()
  const { exec } = runner({ fail: true })

  await assert.rejects(ensureCodeVenv({ home, exec }), error => {
    assert.equal(error.code, 'FORGE_CODE_ENV_MISSING')
    assert.match(error.message, /no network/)
    return true
  })
  assert.equal(existsSync(venvDir), false)
})

test('without uv and without Python there is nothing to create it with', async () => {
  const { home } = await workspace()
  const { exec } = runner({ uv: false, python: false })

  await assert.rejects(ensureCodeVenv({ home, exec }), { code: 'FORGE_CODE_ENV_MISSING' })
})

test('a caller that arrives while the environment is being created shares its outcome', async () => {
  const { home, venvDir } = await workspace()
  const { exec, calls } = runner({ uv: false, fail: true })

  const first = ensureCodeVenv({ home, exec })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(existsSync(join(venvDir, 'bin', 'python')), true)
  const second = ensureCodeVenv({ home, exec })
  const results = await Promise.allSettled([first, second])

  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.code, 'FORGE_CODE_ENV_MISSING')
  }
  assert.equal(created(calls).length, 1)
})

test('a Python older than 3.10 is not used', async () => {
  const { home } = await workspace()
  const { exec, calls } = runner({ uv: false, pythonVersion: 'Python 3.9.18' })

  await assert.rejects(ensureCodeVenv({ home, exec }), { code: 'FORGE_CODE_ENV_MISSING' })
  assert.deepEqual(created(calls), [])
})
