import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ForgeOperations } from '../../packages/core/lib/index.js'
import { startGateway } from './gateway.mjs'

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'skills', 'forge2-minimal')

/**
 * ForgeOperations over the fixture skill forge2-minimal, whose runtime is a fake gateway made from `tools`.
 * `runtimeFields` overrides fields of that runtime; `options` goes to the ForgeOperations constructor.
 * The sessions are ended before the gateway closes. Returns { operations, gateway, runtime, home };
 * the test may change `runtime` (for example its status).
 */
export async function setupCode(t, tools, runtimeFields = {}, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'forge-code-'))
  const operations = new ForgeOperations({ home, ...options })
  t.after(async () => {
    await operations.codeDispose()
    await rm(home, { recursive: true, force: true })
  })
  await cp(FIXTURE, join(home, 'skills', 'forge2-minimal'), { recursive: true })
  const gateway = await startGateway(t, tools)
  const runtime = {
    skill: 'forge2-minimal',
    status: 'healthy',
    forgeVersion: '2',
    gatewayUrl: gateway.url,
    startedAt: '2026-12-17T00:00:00.000Z',
    ...runtimeFields,
  }
  operations.runtime.status = async name => (name === 'forge2-minimal' ? runtime : undefined)
  operations.codePython = async () => 'python3'
  return { operations, gateway, runtime, home }
}

/** The event log, once it contains `text`: events are appended without being awaited. */
export async function eventLog(home, text) {
  const path = join(home, 'runtime', 'logs', 'events.jsonl')
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const content = await readFile(path, 'utf8').catch(() => '')
    if (content.includes(text)) return content
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`the event log never contained ${text}`)
}
