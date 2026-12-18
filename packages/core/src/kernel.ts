import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { ForgeError } from './errors.js'
import type { ResultImage } from './images.js'

const KERNEL_SCRIPT = fileURLToPath(new URL('./kernel.py', import.meta.url))
const READY_TIMEOUT_MS = 15000
const STREAM_DRAIN_MS = 2000
const END_MARKER_WAIT_MS = 2000
const MAX_TIMER_MS = 2147483647
const DEFAULT_GRACE_MS = 5000
const STDERR_TAIL_LENGTH = 2000
const NOT_RUN_ERROR = 'not run: the call was stopped before the code started'
const NOT_STOPPED_ERROR = 'the Python session did not stop and was ended; its variables are gone'

/** A request the code made to the host that did not succeed. */
export interface KernelCallError {
  /** failed → ToolError, unknown → OutcomeUnknown, stopped → ToolStopped, interrupted → KeyboardInterrupt. */
  readonly kind: 'failed' | 'unknown' | 'stopped' | 'interrupted'
  readonly code?: string
  readonly message: string
  readonly retryable?: boolean
  readonly details?: unknown
  readonly skill?: string
  readonly tool?: string
  readonly invocationId?: string
}

/** The host's answer to one request of the running code. */
export type KernelReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: KernelCallError }

/** Answers one request of the running code. `signal` aborts when the code is stopped or the process ends while the request is pending. */
export type KernelDispatch = (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<KernelReply>

/** How a code kernel starts and talks to its Python session. */
export interface CodeKernelOptions {
  /** Interpreter path, or a function that resolves it when the process first starts. */
  readonly python: string | (() => Promise<string>)
  /** Working directory of the process; created when missing. */
  readonly cwd: string
  /** Answers the requests of the running code: tool calls, tool listings and started calls. */
  readonly dispatch: KernelDispatch
  /**
   * Called when running code is told to stop (`ended` false), and when the process ends:
   * reset, dispose, exit or kill (`ended` true), whether or not code is running.
   * The run in progress returns, and a reset starts the new process, only after the promise settles.
   */
  readonly onStop?: (ended: boolean) => Promise<void>
}

/** Options for one run of code. */
export interface KernelRunOptions {
  readonly reset?: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** What one run of code produced. */
export interface KernelRunResult {
  readonly ok: boolean
  /** Everything the process and its children wrote while the code ran, then the value of a final expression. */
  readonly output: string
  /** What the process wrote after the previous code had ended and before this code began, such as the output of background threads; absent when there was none. */
  readonly lateOutput?: string
  readonly error?: string
  /** The images the code handed over with show(), in order. */
  readonly images: readonly ResultImage[]
  /** Why the code was told to stop; absent when nobody stopped it. */
  readonly interrupted?: 'aborted' | 'timeout'
  /** The process was started anew for this run because the previous one had ended; earlier variables are gone. */
  readonly variablesLost: boolean
  /** The process ended during this run: it exited, or did not finish after a stop and was killed. */
  readonly ended: boolean
  readonly elapsedMs: number
}

interface ExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

interface OutputScanner {
  readonly begin: Buffer
  readonly end: Buffer
  readonly run: ActiveRun
  phase: 'begin' | 'collect' | 'done'
  pending: Buffer
}

interface PendingCall {
  readonly id: unknown
  readonly controller: AbortController
  readonly dispatch: Promise<KernelReply>
  stopping: boolean
}

interface ActiveRun {
  readonly id: number
  readonly process: KernelProcess
  readonly resolve: (result: KernelRunResult) => void
  readonly variablesLost: boolean
  readonly pendingCalls: Set<PendingCall>
  readonly execStartedAt: number
  started: boolean
  done: boolean
  error: string | null
  outputEnded: boolean
  stopReason?: 'aborted' | 'timeout'
  settled: boolean
  sigintSent: boolean
  stopInitiated: boolean
  killing: boolean
  outputChunks: Buffer[]
  lateTaken: boolean
  lateOutput?: string
  images: ResultImage[]
  timeoutTimer?: NodeJS.Timeout
  graceTimer?: NodeJS.Timeout
  endTimer?: NodeJS.Timeout
  abort?: AbortSignal
  abortListener?: () => void
  stopHook?: Promise<void>
}

interface KernelProcess {
  readonly child: ChildProcess
  readonly input: Writable
  readonly output: Readable
  readonly errors: Readable
  readonly messages: Readable
  readonly marker: string
  readonly exited: Promise<ExitInfo>
  readonly cleanupDone: Promise<void>
  readonly resolveExited: (info: ExitInfo) => void
  readonly resolveCleanup: () => void
  alive: boolean
  ready: boolean
  ending: boolean
  reportedEnd: boolean
  exitSettled: boolean
  outputEnded: boolean
  messagesEnded: boolean
  cleanupStarted: boolean
  cleanupFinished: boolean
  cleanupTimer?: NodeJS.Timeout
  stderrTail: string
  scanner: OutputScanner | null
  onReady?: () => void
  onStartFailure?: (detail: string) => void
  endHook?: Promise<void>
}

function describeExit(info: ExitInfo): string {
  if (info.code !== null) return `exited with code ${info.code}`
  if (info.signal !== null) return `was killed by signal ${info.signal}`
  return 'exited'
}

async function waitFor(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** One persistent Python process. Runs are queued and executed one at a time. */
export class CodeKernel {
  private readonly python: string | (() => Promise<string>)
  private readonly cwd: string
  private readonly dispatch: KernelDispatch
  private readonly onStop: ((ended: boolean) => Promise<void>) | undefined
  /** How long stopped code may take to finish before the process is ended. */
  private readonly graceMs = DEFAULT_GRACE_MS
  private queue: Promise<void> = Promise.resolve()
  private disposed = false
  private disposePromise?: Promise<void>
  private proc: KernelProcess | null = null
  private activeRun: ActiveRun | null = null
  private lossPending = false
  private nextExecId = 1
  private lastEndHook: Promise<void> = Promise.resolve()
  /** Output written outside every run, kept for the next run's result. */
  private lateChunks: Buffer[] = []

  constructor(options: CodeKernelOptions) {
    this.python = options.python
    this.cwd = options.cwd
    this.dispatch = options.dispatch
    this.onStop = options.onStop
  }

  /** Run one cell in the session, queueing it behind earlier runs. */
  run(code: string, options: KernelRunOptions = {}): Promise<KernelRunResult> {
    const result = this.queue.then(() => this.execute(code, options))
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  /** Stop the running code, drop queued runs and end the process. The object is not used afterwards. */
  dispose(): Promise<void> {
    if (this.disposePromise === undefined) this.disposePromise = this.disposeInternal()
    return this.disposePromise
  }

  private async disposeInternal(): Promise<void> {
    this.disposed = true
    const active = this.activeRun
    if (active !== null) this.requestStop(active, 'aborted')
    await this.queue
    const proc = this.proc
    this.proc = null
    if (proc !== null) await this.endProcess(proc)
    await this.lastEndHook
  }

  private async execute(code: string, options: KernelRunOptions): Promise<KernelRunResult> {
    const notRun = (): KernelRunResult => ({
      ok: false,
      output: '',
      error: NOT_RUN_ERROR,
      images: [],
      interrupted: 'aborted',
      variablesLost: false,
      ended: false,
      elapsedMs: 0,
    })
    if (this.disposed || options.signal?.aborted) return notRun()
    if (options.reset === true) {
      this.lossPending = false
      const existing = this.proc
      this.proc = null
      if (existing !== null) await this.endProcess(existing)
    }
    let variablesLost = false
    if (this.proc === null || !this.proc.alive) {
      this.proc = null
      await this.lastEndHook
      if (this.disposed || options.signal?.aborted) return notRun()
      const lost = this.lossPending
      const started = await this.startProcess()
      this.lossPending = false
      this.proc = started
      variablesLost = lost
    }
    if (this.disposed || options.signal?.aborted) return notRun()
    if (code.trim() === '') {
      const lateOutput = this.takeLateText()
      return {
        ok: true,
        output: '',
        ...(lateOutput === undefined ? {} : { lateOutput }),
        images: [],
        variablesLost,
        ended: false,
        elapsedMs: 0,
      }
    }
    const proc = this.proc
    const id = this.nextExecId
    this.nextExecId += 1
    let resolveRun!: (result: KernelRunResult) => void
    const result = new Promise<KernelRunResult>(resolve => { resolveRun = resolve })
    const run: ActiveRun = {
      id,
      process: proc,
      resolve: resolveRun,
      variablesLost,
      pendingCalls: new Set(),
      execStartedAt: Date.now(),
      started: false,
      done: false,
      error: null,
      outputEnded: false,
      settled: false,
      sigintSent: false,
      stopInitiated: false,
      killing: false,
      outputChunks: [],
      lateTaken: false,
      images: [],
    }
    proc.scanner = {
      begin: Buffer.from(`\x1e${proc.marker} begin ${id}\n`, 'utf8'),
      end: Buffer.from(`\x1e${proc.marker} end ${id}\n`, 'utf8'),
      run,
      phase: 'begin',
      pending: Buffer.alloc(0),
    }
    this.activeRun = run
    if (options.signal !== undefined) {
      run.abort = options.signal
      const listener = (): void => { this.requestStop(run, 'aborted') }
      run.abortListener = listener
      options.signal.addEventListener('abort', listener, { once: true })
    }
    proc.input.write(`${JSON.stringify({ op: 'exec', id, code, marker: proc.marker })}\n`)
    if (options.timeoutMs !== undefined) {
      const delay = Math.min(options.timeoutMs, MAX_TIMER_MS)
      run.timeoutTimer = setTimeout(() => {
        run.timeoutTimer = undefined
        this.requestStop(run, 'timeout')
      }, delay)
    }
    return result
  }

  private async startProcess(): Promise<KernelProcess> {
    const python = typeof this.python === 'function' ? await this.python() : this.python
    await mkdir(this.cwd, { recursive: true })
    const child = spawn(python, ['-u', KERNEL_SCRIPT], {
      cwd: this.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    const stdio = child.stdio as (Readable | Writable | null)[]
    const input = stdio[3] as Writable
    const output = stdio[1] as Readable
    const errors = stdio[2] as Readable
    const messages = stdio[4] as Readable
    let resolveExited!: (info: ExitInfo) => void
    const exited = new Promise<ExitInfo>(resolve => { resolveExited = resolve })
    let resolveCleanup!: () => void
    const cleanupDone = new Promise<void>(resolve => { resolveCleanup = resolve })
    const proc: KernelProcess = {
      child,
      input,
      output,
      errors,
      messages,
      marker: randomBytes(16).toString('hex'),
      exited,
      cleanupDone,
      resolveExited,
      resolveCleanup,
      alive: true,
      ready: false,
      ending: false,
      reportedEnd: false,
      exitSettled: false,
      outputEnded: false,
      messagesEnded: false,
      cleanupStarted: false,
      cleanupFinished: false,
      stderrTail: '',
      scanner: null,
    }
    this.attachProcess(proc)
    try {
      await this.waitForReady(proc)
    } catch (error) {
      await this.stopFailedStart(proc)
      const detail = proc.stderrTail.length > 0 ? proc.stderrTail : (error as Error).message
      throw new ForgeError('FORGE_CODE_KERNEL', `the Python session did not start: ${detail}`)
    }
    return proc
  }

  private attachProcess(proc: KernelProcess): void {
    const ignore = (): void => undefined
    proc.child.on('error', error => { this.handleProcessError(proc, error) })
    proc.output.on('error', ignore)
    proc.errors.on('error', ignore)
    proc.input.on('error', ignore)
    proc.messages.on('error', ignore)
    proc.errors.on('data', chunk => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      proc.stderrTail = (proc.stderrTail + text).slice(-STDERR_TAIL_LENGTH)
    })
    proc.output.on('data', chunk => {
      this.feedOutput(proc, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    let pending: Buffer[] = []
    let pendingBytes = 0
    proc.messages.on('data', chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      let start = 0
      while (start < buffer.length) {
        const newline = buffer.indexOf(10, start)
        if (newline === -1) {
          const piece = buffer.subarray(start)
          pending.push(piece)
          pendingBytes += piece.length
          return
        }
        const piece = buffer.subarray(start, newline)
        let line: Buffer
        if (pending.length === 0) {
          line = piece
        } else {
          pending.push(piece)
          pendingBytes += piece.length
          line = Buffer.concat(pending, pendingBytes)
          pending = []
          pendingBytes = 0
        }
        start = newline + 1
        let message: unknown
        try {
          message = JSON.parse(line.toString('utf8'))
        } catch {
          continue
        }
        this.handleMessage(proc, message)
      }
    })
    const outputEnded = (): void => {
      proc.outputEnded = true
      this.maybeFinishCleanup(proc)
    }
    const messagesEnded = (): void => {
      proc.messagesEnded = true
      this.maybeFinishCleanup(proc)
    }
    proc.output.on('end', outputEnded)
    proc.output.on('close', outputEnded)
    proc.messages.on('end', messagesEnded)
    proc.messages.on('close', messagesEnded)
    proc.child.on('exit', (code, signal) => { this.handleExit(proc, { code, signal }) })
  }

  private waitForReady(proc: KernelProcess): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        proc.onReady = undefined
        proc.onStartFailure = undefined
        if (error === undefined) resolve()
        else reject(error)
      }
      timer = setTimeout(
        () => finish(new Error(`timed out after ${READY_TIMEOUT_MS / 1000} seconds`)),
        READY_TIMEOUT_MS,
      )
      proc.onReady = () => finish()
      proc.onStartFailure = detail => finish(new Error(detail))
    })
  }

  private handleMessage(proc: KernelProcess, message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const record = message as Record<string, unknown>
    if (record.op === 'ready') {
      if (!proc.ready) {
        proc.ready = true
        proc.onReady?.()
      }
      return
    }
    const run = this.activeRun
    if (run === null || run.process !== proc || run.settled || run.killing) return
    if (record.op === 'started' && record.id === run.id) {
      if (!run.started) {
        run.started = true
        if (run.stopReason !== undefined) this.initiateStop(run)
      }
      return
    }
    if (record.op === 'call') {
      this.handleCall(run, record)
      return
    }
    if (record.op === 'image') {
      run.images.push({
        name: typeof record.name === 'string' ? record.name : '',
        contentType: typeof record.content_type === 'string' ? record.content_type : '',
        data: Buffer.from(typeof record.data === 'string' ? record.data : '', 'base64'),
      })
      return
    }
    if (record.op === 'done' && record.id === run.id) {
      run.done = true
      run.error = typeof record.error === 'string' ? record.error : null
      if (run.timeoutTimer !== undefined) {
        clearTimeout(run.timeoutTimer)
        run.timeoutTimer = undefined
      }
      if (run.outputEnded) {
        this.finishDone(run)
        return
      }
      if (run.endTimer === undefined) {
        run.endTimer = setTimeout(() => {
          run.endTimer = undefined
          this.finishDone(run)
        }, END_MARKER_WAIT_MS)
      }
    }
  }

  private feedOutput(proc: KernelProcess, chunk: Buffer): void {
    const scanner = proc.scanner
    if (scanner === null || scanner.phase === 'done') {
      this.lateChunks.push(chunk)
      return
    }
    const data = scanner.pending.length === 0 ? chunk : Buffer.concat([scanner.pending, chunk])
    scanner.pending = Buffer.alloc(0)
    if (scanner.phase === 'begin') {
      const index = data.indexOf(scanner.begin)
      if (index === -1) {
        const keep = scanner.begin.length - 1
        if (data.length > keep) {
          this.lateChunks.push(data.subarray(0, data.length - keep))
          scanner.pending = data.subarray(data.length - keep)
        } else {
          scanner.pending = data
        }
        return
      }
      if (index > 0) this.lateChunks.push(data.subarray(0, index))
      this.takeLateOutput(scanner.run)
      const rest = data.subarray(index + scanner.begin.length)
      scanner.phase = 'collect'
      if (rest.length === 0) return
      this.feedOutput(proc, rest)
      return
    }
    const index = data.indexOf(scanner.end)
    if (index === -1) {
      const keep = scanner.end.length - 1
      if (data.length > keep) {
        scanner.run.outputChunks.push(data.subarray(0, data.length - keep))
        scanner.pending = data.subarray(data.length - keep)
      } else {
        scanner.pending = data
      }
      return
    }
    if (index > 0) scanner.run.outputChunks.push(data.subarray(0, index))
    scanner.phase = 'done'
    scanner.pending = Buffer.alloc(0)
    scanner.run.outputEnded = true
    const rest = data.subarray(index + scanner.end.length)
    if (rest.length > 0) this.lateChunks.push(rest)
    if (scanner.run.done && !scanner.run.settled) this.finishDone(scanner.run)
  }

  private takeOutput(run: ActiveRun): string {
    const proc = run.process
    const scanner = proc.scanner
    if (scanner !== null && scanner.run === run) {
      if (scanner.phase === 'collect') run.outputChunks.push(scanner.pending)
      if (scanner.phase === 'begin') this.lateChunks.push(scanner.pending)
      proc.scanner = null
    }
    this.takeLateOutput(run)
    return Buffer.concat(run.outputChunks).toString('utf8')
  }

  /** Give a run the output written before it began, once. */
  private takeLateOutput(run: ActiveRun): void {
    if (run.lateTaken) return
    run.lateTaken = true
    const text = this.takeLateText()
    if (text !== undefined) run.lateOutput = text
  }

  private takeLateText(): string | undefined {
    if (this.lateChunks.length === 0) return undefined
    const text = Buffer.concat(this.lateChunks).toString('utf8')
    this.lateChunks = []
    return text.length === 0 ? undefined : text
  }

  private releaseRun(run: ActiveRun): void {
    if (run.timeoutTimer !== undefined) {
      clearTimeout(run.timeoutTimer)
      run.timeoutTimer = undefined
    }
    if (run.graceTimer !== undefined) {
      clearTimeout(run.graceTimer)
      run.graceTimer = undefined
    }
    if (run.endTimer !== undefined) {
      clearTimeout(run.endTimer)
      run.endTimer = undefined
    }
    if (run.abort !== undefined && run.abortListener !== undefined) {
      run.abort.removeEventListener('abort', run.abortListener)
    }
    run.abort = undefined
    run.abortListener = undefined
    if (this.activeRun === run) this.activeRun = null
  }

  private callOnStop(ended: boolean): Promise<void> {
    const hook = this.onStop
    if (hook === undefined) return Promise.resolve()
    try {
      return Promise.resolve(hook(ended)).catch(() => undefined)
    } catch {
      return Promise.resolve()
    }
  }

  private notifyEnded(proc: KernelProcess): Promise<void> {
    if (proc.endHook === undefined) {
      const hook = this.callOnStop(true)
      proc.endHook = hook
      this.lastEndHook = Promise.all([this.lastEndHook, hook]).then(() => undefined)
    }
    return proc.endHook
  }

  private settleRun(run: ActiveRun, result: KernelRunResult): void {
    const hooks: Promise<void>[] = []
    if (run.stopHook !== undefined) hooks.push(run.stopHook)
    if (run.process.endHook !== undefined) hooks.push(run.process.endHook)
    if (hooks.length === 0) {
      run.resolve(result)
      return
    }
    void Promise.all(hooks).then(() => { run.resolve(result) })
  }

  private finishDone(run: ActiveRun): void {
    if (run.settled || run.killing) return
    run.settled = true
    const output = this.takeOutput(run)
    this.releaseRun(run)
    const result: KernelRunResult = {
      ok: run.error === null,
      output,
      ...(run.lateOutput === undefined ? {} : { lateOutput: run.lateOutput }),
      ...(run.error === null ? {} : { error: run.error }),
      images: [...run.images],
      ...(run.stopReason === undefined ? {} : { interrupted: run.stopReason }),
      variablesLost: run.variablesLost,
      ended: !run.process.alive,
      elapsedMs: Date.now() - run.execStartedAt,
    }
    this.settleRun(run, result)
  }

  private finishCrash(run: ActiveRun, info: ExitInfo): void {
    if (run.settled) return
    run.settled = true
    const output = this.takeOutput(run)
    this.releaseRun(run)
    const detail = info.code !== null ? `code ${info.code}` : `signal ${info.signal ?? 'unknown'}`
    const result: KernelRunResult = {
      ok: false,
      output,
      ...(run.lateOutput === undefined ? {} : { lateOutput: run.lateOutput }),
      error: `the Python session exited (${detail}); its variables are gone`,
      images: [...run.images],
      ...(run.stopReason === undefined ? {} : { interrupted: run.stopReason }),
      variablesLost: run.variablesLost,
      ended: true,
      elapsedMs: Date.now() - run.execStartedAt,
    }
    this.settleRun(run, result)
  }

  private finishKilled(run: ActiveRun): void {
    if (run.settled) return
    run.settled = true
    const proc = run.process
    const output = this.takeOutput(run)
    this.releaseRun(run)
    if (this.proc === proc) this.proc = null
    proc.reportedEnd = true
    this.lossPending = true
    const result: KernelRunResult = {
      ok: false,
      output,
      ...(run.lateOutput === undefined ? {} : { lateOutput: run.lateOutput }),
      error: NOT_STOPPED_ERROR,
      images: [...run.images],
      ...(run.stopReason === undefined ? {} : { interrupted: run.stopReason }),
      variablesLost: run.variablesLost,
      ended: true,
      elapsedMs: Date.now() - run.execStartedAt,
    }
    this.settleRun(run, result)
  }

  private requestStop(run: ActiveRun, reason: 'aborted' | 'timeout'): void {
    if (run.settled) return
    if (run.stopReason === undefined) run.stopReason = reason
    if (run.timeoutTimer !== undefined) {
      clearTimeout(run.timeoutTimer)
      run.timeoutTimer = undefined
    }
    if (run.started) this.initiateStop(run)
  }

  private initiateStop(run: ActiveRun): void {
    if (run.settled || run.stopInitiated) return
    run.stopInitiated = true
    const stopHook = this.callOnStop(false)
    run.stopHook = stopHook
    const pending = [...run.pendingCalls]
    if (pending.length === 0) {
      this.sendSigint(run)
      return
    }
    for (const call of pending) {
      call.stopping = true
      call.controller.abort()
    }
    void Promise.all([...pending.map(call => call.dispatch), stopHook]).then(() => {
      if (run.settled) return
      const proc = run.process
      if (!proc.alive) return
      for (const call of pending) {
        run.pendingCalls.delete(call)
        this.writeReply(proc, call.id, {
          ok: false,
          error: { kind: 'interrupted', message: 'the code was stopped' },
        })
      }
      this.startGraceTimer(run)
    })
  }

  private async abortPendingCalls(run: ActiveRun): Promise<void> {
    const pending = [...run.pendingCalls]
    for (const call of pending) {
      call.stopping = true
      call.controller.abort()
    }
    await Promise.all(pending.map(call => call.dispatch))
    for (const call of pending) run.pendingCalls.delete(call)
  }

  private handleCall(run: ActiveRun, record: Record<string, unknown>): void {
    const id = record.id
    if (run.stopReason !== undefined && record.after_stop !== true) {
      this.writeReply(run.process, id, {
        ok: false,
        error: { kind: 'interrupted', message: 'the code was stopped' },
      })
      return
    }
    const method = typeof record.method === 'string' ? record.method : ''
    const rawParams = record.params
    const params = typeof rawParams === 'object' && rawParams !== null && !Array.isArray(rawParams)
      ? rawParams as Record<string, unknown>
      : {}
    const controller = new AbortController()
    const pending: PendingCall = {
      id,
      controller,
      dispatch: this.dispatchCall(method, params, controller.signal),
      stopping: false,
    }
    run.pendingCalls.add(pending)
    void pending.dispatch.then(reply => {
      if (pending.stopping) return
      run.pendingCalls.delete(pending)
      if (!run.settled && run.process.alive) this.writeReply(run.process, pending.id, reply)
    })
  }

  private async dispatchCall(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<KernelReply> {
    try {
      const reply = await this.dispatch(method, params, signal)
      if (reply.ok) return reply
      return { ok: false, error: this.withCallSource(reply.error, params) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        error: this.withCallSource({ kind: 'failed', code: 'FORGE_INTERNAL', message }, params),
      }
    }
  }

  private withCallSource(error: KernelCallError, params: Record<string, unknown>): KernelCallError {
    const skill = typeof error.skill === 'string'
      ? error.skill
      : typeof params.skill === 'string' ? params.skill : undefined
    const tool = typeof error.tool === 'string'
      ? error.tool
      : typeof params.tool === 'string' ? params.tool : undefined
    return {
      ...error,
      ...(skill === undefined ? {} : { skill }),
      ...(tool === undefined ? {} : { tool }),
    }
  }

  private writeReply(proc: KernelProcess, id: unknown, reply: KernelReply): void {
    if (!proc.alive || proc.input.destroyed || proc.input.writableEnded) return
    const message = reply.ok
      ? { op: 'reply', id, ok: true, value: reply.value }
      : { op: 'reply', id, ok: false, error: reply.error }
    try {
      proc.input.write(`${JSON.stringify(message)}\n`)
    } catch {
      // A write to a process that just exited is handled by its exit.
    }
  }

  private sendSigint(run: ActiveRun): void {
    if (run.sigintSent || run.settled) return
    if (run.process.alive) run.process.child.kill('SIGINT')
    run.sigintSent = true
    this.startGraceTimer(run)
  }

  private startGraceTimer(run: ActiveRun): void {
    if (run.settled || run.graceTimer !== undefined) return
    run.graceTimer = setTimeout(() => {
      run.graceTimer = undefined
      this.handleGrace(run)
    }, this.graceMs)
  }

  private handleGrace(run: ActiveRun): void {
    if (run.settled || run.done || !run.process.alive || run.killing) return
    run.killing = true
    const proc = run.process
    const pending = [...run.pendingCalls]
    for (const call of pending) {
      call.stopping = true
      call.controller.abort()
    }
    if (this.proc === proc) this.proc = null
    proc.reportedEnd = true
    this.lossPending = true
    if (proc.alive) proc.child.kill('SIGKILL')
    void Promise.all([
      proc.exited,
      ...pending.map(call => call.dispatch),
    ]).then(() => {
      for (const call of pending) run.pendingCalls.delete(call)
      if (run.settled) return
      this.finishKilled(run)
    })
  }

  private handleExit(proc: KernelProcess, info: ExitInfo): void {
    proc.alive = false
    if (!proc.exitSettled) {
      proc.exitSettled = true
      proc.resolveExited(info)
    }
    this.beginCleanup(proc)
    void this.notifyEnded(proc)
    if (!proc.ready) {
      proc.onStartFailure?.(describeExit(info))
      return
    }
    if (proc.ending || proc.reportedEnd) {
      if (this.proc === proc) this.proc = null
      return
    }
    if (this.proc === proc) this.proc = null
    this.lossPending = true
    const run = this.activeRun
    if (run === null || run.process !== proc || run.settled || run.killing) return
    void proc.cleanupDone.then(async () => {
      if (run.settled) return
      await this.abortPendingCalls(run)
      if (run.settled) return
      if (run.done) this.finishDone(run)
      else this.finishCrash(run, info)
    })
  }

  private handleProcessError(proc: KernelProcess, error: Error): void {
    if (proc.ready) return
    proc.alive = false
    if (!proc.exitSettled) {
      proc.exitSettled = true
      proc.resolveExited({ code: null, signal: null })
    }
    this.finishCleanup(proc)
    proc.onStartFailure?.(error.message)
  }

  private beginCleanup(proc: KernelProcess): void {
    if (proc.cleanupStarted || proc.cleanupFinished) return
    proc.cleanupStarted = true
    if (proc.outputEnded && proc.messagesEnded) {
      this.finishCleanup(proc)
      return
    }
    proc.cleanupTimer = setTimeout(() => {
      proc.cleanupTimer = undefined
      this.finishCleanup(proc)
    }, STREAM_DRAIN_MS)
  }

  private maybeFinishCleanup(proc: KernelProcess): void {
    if (!proc.cleanupStarted || proc.cleanupFinished) return
    if (!proc.outputEnded || !proc.messagesEnded) return
    if (proc.cleanupTimer !== undefined) {
      clearTimeout(proc.cleanupTimer)
      proc.cleanupTimer = undefined
    }
    this.finishCleanup(proc)
  }

  private finishCleanup(proc: KernelProcess): void {
    if (proc.cleanupFinished) return
    proc.cleanupFinished = true
    if (proc.cleanupTimer !== undefined) {
      clearTimeout(proc.cleanupTimer)
      proc.cleanupTimer = undefined
    }
    this.destroyStreams(proc)
    proc.resolveCleanup()
  }

  private destroyStreams(proc: KernelProcess): void {
    proc.output.destroy()
    proc.errors.destroy()
    proc.input.destroy()
    proc.messages.destroy()
  }

  private async endProcess(proc: KernelProcess): Promise<void> {
    proc.ending = true
    const hook = this.notifyEnded(proc)
    if (proc.alive) {
      proc.input.end()
      const exited = await waitFor(proc.exited, STREAM_DRAIN_MS)
      if (!exited && proc.alive) {
        proc.child.kill('SIGKILL')
        await waitFor(proc.exited, STREAM_DRAIN_MS)
      }
    }
    if (!proc.cleanupFinished) {
      if (proc.alive) this.finishCleanup(proc)
      else await proc.cleanupDone
    }
    await proc.cleanupDone
    await hook
  }

  private async stopFailedStart(proc: KernelProcess): Promise<void> {
    proc.ending = true
    if (proc.alive) proc.child.kill('SIGKILL')
    const exited = await waitFor(proc.exited, STREAM_DRAIN_MS)
    if (!exited) {
      proc.alive = false
      if (!proc.exitSettled) {
        proc.exitSettled = true
        proc.resolveExited({ code: null, signal: null })
      }
      this.finishCleanup(proc)
    } else if (!proc.cleanupFinished) {
      await proc.cleanupDone
    }
    await proc.cleanupDone
  }
}
