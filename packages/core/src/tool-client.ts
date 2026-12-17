import { ForgeError } from './errors.js'

/** The error object a Gateway sent with a refusal. */
export interface GatewayErrorBody {
  readonly code?: string
  readonly message?: string
  readonly retryable?: boolean
  readonly details?: unknown
}

/** A Gateway request that failed. `httpStatus` is absent when no response arrived; `body` is the Gateway's own error object, when it sent one. */
export class GatewayRequestError extends ForgeError {
  /** `request` is `"<METHOD> <path>"`, given when a response arrived. */
  constructor(message: string, readonly httpStatus?: number, readonly body?: GatewayErrorBody, readonly request?: string) {
    super('FORGE_GATEWAY_UNREACHABLE', message)
  }
}

/** Terminal phases defined by the Forge Gateway Action/Session state machine. */
export const TERMINAL_INVOCATION_PHASES = new Set<string>([
  'completed',
  'failed',
  'cancelled',
  'stopped',
  'unknown',
])

const TERMINAL_SSE_EVENTS = new Set<string>([
  'executor_completed',
  'executor_failed',
  'cancelled',
  'stopped',
])

/** Default client-side SSE wait budget for async Action/Session invocations (ms). */
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000

/** One ToolSpec as exposed by the Gateway. */
export interface GatewayTool {
  readonly toolId: string
  readonly semantics?: string
  readonly endpointId?: string
  readonly operation?: string
  readonly raw: unknown
}

/** Normalized result of a gateway call. */
export interface GatewayResult {
  readonly ok: boolean
  readonly httpStatus: number
  readonly invocationId?: string
  readonly phase?: string
  readonly data: unknown
}

/** One parsed Server-Sent Event frame from `GET /invocations/{id}/events`. */
export interface InvocationEvent {
  readonly id?: string
  readonly event: string
  readonly data: unknown
  readonly sequence?: number
}

/** Options for SSE-backed invocation waiting. */
export interface WaitInvocationOptions {
  readonly timeoutMs?: number
  readonly onEvent?: (event: InvocationEvent) => void
  readonly maxReconnects?: number
  readonly reconnectDelayMs?: number
}

/** Structured outcome of waiting for an invocation to reach a terminal phase. */
export interface WaitInvocationResult {
  readonly ok: boolean
  readonly invocationId: string
  readonly phase: string
  readonly terminal: boolean
  readonly timedOut: boolean
  readonly via: 'sse' | 'snapshot'
  readonly status: unknown
  readonly result: unknown
  readonly outputs: unknown
  readonly error?: unknown
  readonly eventsCount: number
  readonly lastEventId?: string
}

/**
 * Anonymous HTTP client for the Forge Tool API.
 *
 * The gateway URL always comes from the skill manifest; this client never
 * guesses a port.
 */
export class ForgeToolClient {
  readonly gatewayUrl: string
  private readonly timeoutMs: number

  constructor(gatewayUrl: string, timeoutMs = 15000) {
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, '')
    this.timeoutMs = timeoutMs
  }

  /** Discover the tools the running gateway exposes. */
  async tools(): Promise<GatewayTool[]> {
    const value = (await this.request('GET', '/tools')).data as unknown
    const data = (value as { data?: unknown })?.data ?? value
    const list = Array.isArray(data) ? data : (data as { tools?: unknown })?.tools
    if (!Array.isArray(list)) return []
    return list.map(item => {
      const record = item as Record<string, unknown>
      const toolId = String(record['tool_id'] ?? record['id'] ?? record['name'] ?? '')
      return {
        toolId,
        semantics: typeof record['semantics'] === 'string' ? record['semantics'] : undefined,
        endpointId: typeof record['endpoint_id'] === 'string' ? record['endpoint_id'] : undefined,
        operation: typeof record['operation'] === 'string' ? record['operation'] : undefined,
        raw: item,
      }
    }).filter(tool => tool.toolId.length > 0)
  }

  /** Read the live context/readiness of one tool without invoking it. */
  async context(toolId: string): Promise<unknown> {
    return (await this.request('GET', `/tools/${encodeURIComponent(toolId)}/context`)).data
  }

  /** Invoke a tool; queries route through their endpoint operation, actions through the tool id. */
  async invoke(toolId: string, args: Record<string, unknown>, timeoutMs?: number): Promise<GatewayResult> {
    const spec = await this.spec(toolId)
    const isQuery = spec?.semantics === 'query' && spec.endpointId !== undefined && spec.operation !== undefined
    const path = isQuery
      ? `/tools/${encodeURIComponent(spec.endpointId!)}/${encodeURIComponent(spec.operation!)}:invoke`
      : `/tools/${encodeURIComponent(toolId)}:invoke`
    // Only bound `timeout_ms` on queries (or when explicitly requested by the caller).
    // Actions/sessions use the gateway's configured `tools.invoke_timeout_ms` instead of
    // being artificially capped to this client's 15 s HTTP request timeout.
    const body: Record<string, unknown> = { arguments: args }
    if (timeoutMs !== undefined) {
      body['timeout_ms'] = timeoutMs
    } else if (isQuery) {
      body['timeout_ms'] = Math.min(this.timeoutMs, 20000)
    }
    return this.request('POST', path, body)
  }

  private async spec(toolId: string): Promise<GatewayTool | undefined> {
    try {
      const tools = await this.tools()
      return tools.find(tool => tool.toolId === toolId)
    } catch {
      return undefined
    }
  }

  /** Read invocation status. */
  async invocation(invocationId: string): Promise<unknown> {
    return (await this.request('GET', `/invocations/${encodeURIComponent(invocationId)}`)).data
  }

  /** Read invocation result. */
  async result(invocationId: string): Promise<unknown> {
    return (await this.request('GET', `/invocations/${encodeURIComponent(invocationId)}/result`)).data
  }

  /**
   * Subscribe to Gateway SSE `GET /invocations/{id}/events` until the invocation
   * reaches a terminal phase (`completed | failed | cancelled | stopped | unknown`)
   * or `timeoutMs` elapses.
   *
   * - Supports `Last-Event-ID` reconnection across transient stream drops.
   * - Recovers cleanly from `410 Gone` (stale `Last-Event-ID`) via snapshot check.
   * - Degrades to a single read-only snapshot on legacy gateways without `/events`.
   * - Never retries or re-invokes the underlying physical action on timeout.
   */
  async waitInvocation(invocationId: string, options: WaitInvocationOptions = {}): Promise<WaitInvocationResult> {
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    const maxReconnects = Math.max(0, options.maxReconnects ?? 5)
    const reconnectDelayMs = Math.max(0, options.reconnectDelayMs ?? 150)
    const deadline = Date.now() + timeoutMs
    const eventsPath = `/invocations/${encodeURIComponent(invocationId)}/events`

    let lastEventId: string | undefined
    let eventsCount = 0
    let reconnects = 0
    let sawSse = false
    let timedOut = false
    let terminalSeen = false

    while (Date.now() < deadline && !terminalSeen) {
      const remaining = Math.max(1, deadline - Date.now())
      const headers: Record<string, string> = {
        accept: 'text/event-stream',
        'cache-control': 'no-cache',
      }
      if (lastEventId !== undefined) {
        headers['last-event-id'] = lastEventId
      }

      let response: Response
      try {
        response = await fetch(`${this.gatewayUrl}${eventsPath}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(remaining),
        })
      } catch (error) {
        if (isAbortOrTimeout(error) || Date.now() >= deadline) {
          timedOut = true
          break
        }
        reconnects += 1
        if (reconnects > maxReconnects || Date.now() >= deadline) {
          throw new ForgeError('FORGE_GATEWAY_UNREACHABLE', `GET ${eventsPath}: ${(error as Error).message}`)
        }
        await sleep(Math.min(reconnectDelayMs, Math.max(0, deadline - Date.now())))
        continue
      }

      if (response.status === 410) {
        // Retained event window moved past our Last-Event-ID: drop cursor and inspect snapshot.
        await response.body?.cancel().catch(() => undefined)
        lastEventId = undefined
        const snap = await this.invocation(invocationId)
        if (TERMINAL_INVOCATION_PHASES.has(extractPhase(snap))) {
          terminalSeen = true
          break
        }
        reconnects += 1
        if (reconnects > maxReconnects) break
        await sleep(Math.min(reconnectDelayMs, Math.max(0, deadline - Date.now())))
        continue
      }

      if (response.status === 404 || response.status === 405 || response.status === 501) {
        // Either invocation does not exist (confirmed by invocation() below) or legacy gateway lacks /events.
        await response.body?.cancel().catch(() => undefined)
        return this.finalizeWait(invocationId, { sawSse: false, timedOut: false, eventsCount, lastEventId })
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        if ((response.status === 502 || response.status === 503) && reconnects < maxReconnects && Date.now() < deadline) {
          reconnects += 1
          await sleep(Math.min(reconnectDelayMs, Math.max(0, deadline - Date.now())))
          continue
        }
        throw new ForgeError('FORGE_GATEWAY_UNREACHABLE', `GET ${eventsPath}: HTTP ${response.status} ${text.slice(0, 300)}`)
      }

      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.toLowerCase().includes('text/event-stream') || response.body === null) {
        await response.body?.cancel().catch(() => undefined)
        return this.finalizeWait(invocationId, { sawSse: false, timedOut: false, eventsCount, lastEventId })
      }

      sawSse = true
      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let streamClosedCleanly = false

      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            streamClosedCleanly = true
            break
          }
          buffer += decoder.decode(value, { stream: true })
          const normalized = buffer.replace(/\r\n/g, '\n')
          const parts = normalized.split('\n\n')
          buffer = parts.pop() ?? ''

          for (const rawFrame of parts) {
            const parsed = parseSseFrame(rawFrame)
            if (parsed === null) continue
            eventsCount += 1
            if (parsed.id !== undefined) lastEventId = parsed.id
            options.onEvent?.(parsed)
            if (isTerminalEvent(parsed)) {
              terminalSeen = true
            }
          }
          if (terminalSeen) {
            await reader.cancel().catch(() => undefined)
            break
          }
        }

        if (!terminalSeen && buffer.trim().length > 0) {
          const parsed = parseSseFrame(buffer.replace(/\r\n/g, '\n'))
          if (parsed !== null) {
            eventsCount += 1
            if (parsed.id !== undefined) lastEventId = parsed.id
            options.onEvent?.(parsed)
            if (isTerminalEvent(parsed)) terminalSeen = true
          }
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined)
        if (isAbortOrTimeout(error) || Date.now() >= deadline) {
          timedOut = true
          break
        }
        reconnects += 1
        if (reconnects > maxReconnects || Date.now() >= deadline) {
          throw new ForgeError('FORGE_GATEWAY_UNREACHABLE', `GET ${eventsPath}: ${(error as Error).message}`)
        }
        await sleep(Math.min(reconnectDelayMs, Math.max(0, deadline - Date.now())))
        continue
      } finally {
        reader.releaseLock()
      }

      if (terminalSeen) break

      if (streamClosedCleanly) {
        // Gateway closes the SSE stream immediately after flushing a terminal snapshot.
        // Confirm via snapshot; if still non-terminal (e.g. proxy idle drop), reconnect with Last-Event-ID.
        const snap = await this.invocation(invocationId)
        if (TERMINAL_INVOCATION_PHASES.has(extractPhase(snap))) {
          terminalSeen = true
          break
        }
        reconnects += 1
        if (reconnects > maxReconnects || Date.now() >= deadline) {
          if (Date.now() >= deadline) timedOut = true
          break
        }
        await sleep(Math.min(reconnectDelayMs, Math.max(0, deadline - Date.now())))
      }
    }

    if (!terminalSeen && Date.now() >= deadline) {
      timedOut = true
    }

    return this.finalizeWait(invocationId, { sawSse, timedOut, eventsCount, lastEventId })
  }

  private async finalizeWait(
    invocationId: string,
    meta: { sawSse: boolean; timedOut: boolean; eventsCount: number; lastEventId?: string },
  ): Promise<WaitInvocationResult> {
    const status = await this.invocation(invocationId)
    const phase = extractPhase(status)
    const terminal = TERMINAL_INVOCATION_PHASES.has(phase)
    let result: unknown = null
    try {
      result = await this.result(invocationId)
    } catch {
      result = null
    }
    const { outputs, error } = extractOutputsAndError(status, result)
    const ok = terminal && phase === 'completed' && error === undefined
    return {
      ok,
      invocationId,
      phase,
      terminal,
      timedOut: !terminal && meta.timedOut,
      via: meta.sawSse ? 'sse' : 'snapshot',
      status,
      result,
      outputs,
      ...(error === undefined ? {} : { error }),
      eventsCount: meta.eventsCount,
      ...(meta.lastEventId === undefined ? {} : { lastEventId: meta.lastEventId }),
    }
  }

  /** Request cancellation without asserting that anything stopped. */
  async cancel(invocationId: string): Promise<unknown> {
    return this.request('POST', `/invocations/${encodeURIComponent(invocationId)}/cancel`, {})
  }

  /** Stop an owned session. */
  async stopSession(invocationId: string): Promise<unknown> {
    return this.request('POST', `/invocations/${encodeURIComponent(invocationId)}/stop`, {})
  }

  private async request(method: string, path: string, body?: unknown): Promise<GatewayResult> {
    let response: Response
    try {
      response = await fetch(`${this.gatewayUrl}${path}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new GatewayRequestError(`${path}: ${(error as Error).message}`)
    }
    const text = await response.text()
    let payload: unknown = text
    try {
      payload = text.length === 0 ? undefined : JSON.parse(text)
    } catch {
      // keep raw text
    }
    const record = (payload ?? {}) as Record<string, unknown>
    const data = record['data'] ?? payload
    const invocationId = typeof data === 'object' && data !== null
      ? ((data as Record<string, unknown>)['invocation_id'] as string | undefined)
      : undefined
    const phase = typeof data === 'object' && data !== null
      ? ((data as Record<string, unknown>)['phase'] as string | undefined)
      : undefined
    if (!response.ok) {
      const message = typeof record['message'] === 'string'
        ? record['message']
        : (typeof record['msg'] === 'string' ? record['msg'] : text.slice(0, 300))
      throw new GatewayRequestError(
        `${method} ${path}: HTTP ${response.status} ${message}`,
        response.status,
        gatewayErrorBody(payload),
        `${method} ${path}`,
      )
    }
    return {
      ok: record['ok'] !== false,
      httpStatus: response.status,
      ...(invocationId === undefined ? {} : { invocationId }),
      ...(phase === undefined ? {} : { phase }),
      data: payload,
    }
  }
}

function parseSseFrame(frame: string): InvocationEvent | null {
  let id: string | undefined
  let event = 'message'
  const dataLines: string[] = []
  let hasField = false

  for (const rawLine of frame.split('\n')) {
    if (rawLine.length === 0 || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon)
    let value = colon < 0 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'id') {
      id = value
      hasField = true
    } else if (field === 'event') {
      event = value
      hasField = true
    } else if (field === 'data') {
      dataLines.push(value)
      hasField = true
    }
  }

  if (!hasField && dataLines.length === 0) return null
  const rawData = dataLines.join('\n')
  let data: unknown = rawData
  if (rawData.length > 0) {
    try {
      data = JSON.parse(rawData)
    } catch {
      // keep raw string
    }
  }
  const sequence = parseSequence(id, data)
  return {
    ...(id === undefined ? {} : { id }),
    event,
    data,
    ...(sequence === undefined ? {} : { sequence }),
  }
}

function gatewayErrorBody(payload: unknown): GatewayErrorBody | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const error = (payload as Record<string, unknown>)['error']
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as Record<string, unknown>
  const body: { code?: string; message?: string; retryable?: boolean; details?: unknown } = {}
  if (typeof record['code'] === 'string') body.code = record['code']
  if (typeof record['message'] === 'string') body.message = record['message']
  if (typeof record['retryable'] === 'boolean') body.retryable = record['retryable']
  if (record['details'] !== undefined) body.details = record['details']
  return body
}

function parseSequence(id: string | undefined, data: unknown): number | undefined {
  if (typeof data === 'object' && data !== null) {
    const seq = (data as Record<string, unknown>)['sequence']
    if (typeof seq === 'number' && Number.isInteger(seq)) return seq
  }
  if (id !== undefined && /^\d+$/.test(id)) return Number(id)
  return undefined
}

function isTerminalEvent(ev: InvocationEvent): boolean {
  if (TERMINAL_SSE_EVENTS.has(ev.event)) return true
  if (typeof ev.data === 'object' && ev.data !== null) {
    const record = ev.data as Record<string, unknown>
    if (typeof record['type'] === 'string' && TERMINAL_SSE_EVENTS.has(record['type'])) return true
    if (typeof record['phase'] === 'string' && TERMINAL_INVOCATION_PHASES.has(record['phase'])) return true
    const nested = record['data']
    if (typeof nested === 'object' && nested !== null) {
      const nestedPhase = (nested as Record<string, unknown>)['phase']
      if (typeof nestedPhase === 'string' && TERMINAL_INVOCATION_PHASES.has(nestedPhase)) return true
    }
  }
  return false
}

function unwrapData(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return {}
  const record = payload as Record<string, unknown>
  const inner = record['data']
  if (typeof inner === 'object' && inner !== null) return inner as Record<string, unknown>
  return record
}

function extractPhase(status: unknown): string {
  const inner = unwrapData(status)
  if (typeof inner['phase'] === 'string' && inner['phase'].length > 0) return inner['phase']
  const nestedResult = inner['result']
  if (typeof nestedResult === 'object' && nestedResult !== null) {
    const resultStatus = (nestedResult as Record<string, unknown>)['status']
    if (typeof resultStatus === 'string' && resultStatus.length > 0) return resultStatus
  }
  return 'unknown'
}

function extractOutputsAndError(status: unknown, result: unknown): { outputs: unknown; error?: unknown } {
  const resultInner = unwrapData(result)
  const statusInner = unwrapData(status)
  const resultObj = (resultInner['result'] ?? statusInner['result']) as Record<string, unknown> | undefined
  const outputs = (typeof resultObj === 'object' && resultObj !== null && 'outputs' in resultObj)
    ? resultObj['outputs']
    : ('outputs' in resultInner ? resultInner['outputs'] : null)
  const error = (typeof resultObj === 'object' && resultObj !== null && resultObj['error'] !== undefined && resultObj['error'] !== null)
    ? resultObj['error']
    : (resultInner['error'] ?? statusInner['error'] ?? undefined)
  return { outputs: outputs ?? null, ...(error === undefined || error === null ? {} : { error }) }
}

function isAbortOrTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}
