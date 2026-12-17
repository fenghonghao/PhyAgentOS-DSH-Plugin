import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodeKernel } from '../../packages/core/lib/index.js'

/** Start a CodeKernel in a temporary working directory and dispose of both when the test ends. */
export async function startKernel(t, dispatch = async () => ({ ok: true, value: null }), options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'forge-kernel-'))
  const kernel = new CodeKernel({ python: 'python3', cwd, dispatch, ...options })
  t.after(async () => {
    await kernel.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  return { kernel, cwd }
}
