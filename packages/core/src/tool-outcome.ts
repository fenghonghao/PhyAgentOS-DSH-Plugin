import { ForgeError } from './errors.js'
import { GatewayRequestError } from './tool-client.js'
import type { WaitInvocationResult } from './tool-client.js'

/** What a tool call means for the code that made it. */
export type ToolOutcome =
  | { readonly kind: 'succeeded'; readonly outputs: Record<string, unknown> }
  | { readonly kind: 'failed'; readonly code?: string; readonly message: string; readonly retryable: boolean; readonly details?: unknown }
  | { readonly kind: 'stopped'; readonly message: string }
  | { readonly kind: 'unknown'; readonly code?: string; readonly message: string }

interface ErrorFields {
  readonly code?: string
  readonly message?: string
  readonly retryable: boolean
  readonly details?: unknown
}

const REFUSAL_CODES = new Set<string>([
  'FORGE_TOOL_GATEWAY_BUSY',
  'FORGE_TOOL_ACTION_ADMISSION_REJECTED',
  'FORGE_TOOL_ENDPOINT_UNKNOWN',
  'FORGE_TOOL_OPERATION_NOT_FOUND',
  'FORGE_TOOL_ENDPOINT_UNAVAILABLE',
])

/** Outcome of a call answered in the dispatch response: what `toolCall(..., { wait: false })` returned for a query. */
export function queryOutcome(dispatched: Record<string, unknown>): ToolOutcome {
  const payload = asRecord(dispatched['data'])
  const inner = asRecord(payload?.['data'] ?? payload)
  const response = asRecord(inner?.['response'])
  const result = asRecord(response?.['result'])
  const protocolError = outcomeUnknownError([payload?.['error'], response?.['error'], result?.['error']])
  if (protocolError !== undefined) {
    return unknownOutcome(protocolError.code, protocolError.message ?? 'the outcome is unknown')
  }

  if (dispatched['ok'] === false || payload?.['ok'] === false) {
    const fields = readError(payload?.['error'])
    const message = fields.message ?? stringField(payload, 'message') ?? 'the gateway rejected the call'
    return failedOutcome(fields, message)
  }

  if (response === undefined) {
    return failedOutcome(readError(undefined), 'the gateway response has no data.response')
  }

  const outcome = response['outcome']
  if (outcome !== 'completed') {
    const fields = readError(response['error'])
    return failedOutcome(fields, fields.message ?? `the call outcome is ${textOf(outcome)}`)
  }

  const status = result?.['status']
  if (status === 'succeeded') {
    return { kind: 'succeeded', outputs: outputsOf(result?.['outputs']) }
  }

  const fields = readError(result?.['error'])
  return failedOutcome(fields, fields.message ?? `the result status is ${textOf(status)}`)
}

/** Outcome of an action or session after waiting for it. */
export function invocationOutcome(waited: WaitInvocationResult): ToolOutcome {
  const id = waited.invocationId
  const statusData = asRecord(asRecord(waited.status)?.['data'])
  const resultData = asRecord(asRecord(waited.result)?.['data'])
  const statusResult = asRecord(statusData?.['result'])
  const fetchedResult = resultData?.['status'] === 'available' ? asRecord(resultData['result']) : undefined
  const res = fetchedResult ?? statusResult

  const protocolError = outcomeUnknownError([
    statusData?.['error'],
    statusResult?.['error'],
    resultData?.['error'],
    fetchedResult?.['error'],
  ])
  if (protocolError !== undefined) {
    return unknownOutcome(protocolError.code, protocolError.message ?? `the outcome of invocation ${id} is unknown`)
  }

  const cancelRequested = 'cancelRequested' in waited && waited.cancelRequested === true
  if (!waited.terminal && cancelRequested) {
    return unknownOutcome(undefined, `cancellation of ${id} was not confirmed`)
  }
  if (!waited.terminal) {
    return unknownOutcome(undefined, `invocation ${id} did not reach a terminal phase`)
  }
  if (waited.phase === 'unknown') {
    return unknownOutcome(undefined, `the outcome of invocation ${id} is unknown`)
  }
  if (waited.phase === 'cancelled' || waited.phase === 'stopped') {
    return { kind: 'stopped', message: `invocation ${id} was ${waited.phase}` }
  }

  const resStatus = res?.['status']
  if (resStatus === 'cancelled' || resStatus === 'stopped') {
    return { kind: 'stopped', message: `invocation ${id} was ${resStatus}` }
  }

  if (res === undefined) {
    if (waited.phase === 'failed' && statusData?.['error'] !== undefined) {
      const fields = readError(statusData['error'])
      if (fields.message !== undefined) {
        return unknownOutcome(fields.code, `invocation ${id} failed without a retained result: ${fields.message}`)
      }
      return unknownOutcome(fields.code, `invocation ${id} has no retained result`)
    }
    return unknownOutcome(undefined, `invocation ${id} has no retained result`)
  }

  if (resStatus === 'succeeded') {
    return { kind: 'succeeded', outputs: outputsOf(res['outputs']) }
  }
  if (resStatus === 'failed') {
    const fields = readError(res['error'])
    return failedOutcome(fields, fields.message ?? `invocation ${id} failed`)
  }
  return unknownOutcome(undefined, `invocation ${id} ended with result status ${textOf(resStatus)}`)
}

/** Outcome when dispatching threw. `semantics` is the tool's declared semantics, when known. */
export function dispatchErrorOutcome(error: unknown, semantics: string | undefined): ToolOutcome {
  if (error instanceof GatewayRequestError) {
    const explanation = errorText(error)
    const fields = readError(error.body)
    if (fields.code !== undefined && fields.code.includes('OUTCOME_UNKNOWN')) {
      return unknownOutcome(fields.code, fields.message ?? explanation)
    }
    if (fields.code !== undefined && REFUSAL_CODES.has(fields.code)) {
      return failedFromBody(fields, explanation)
    }
    if (semantics === 'query') {
      if (error.body !== undefined) return failedFromBody(fields, explanation)
      return {
        kind: 'failed',
        code: 'FORGE_GATEWAY_UNREACHABLE',
        message: explanation,
        retryable: error.httpStatus === undefined || error.httpStatus >= 500,
      }
    }
    if (error.httpStatus !== undefined && error.httpStatus >= 400 && error.httpStatus <= 499) {
      if (error.body !== undefined) return failedFromBody(fields, explanation)
      return { kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: explanation, retryable: false }
    }
    return unknownOutcome(undefined, explanation)
  }

  if (error instanceof ForgeError) {
    return { kind: 'failed', code: error.code, message: errorText(error), retryable: false }
  }

  const message = errorText(error)
  if (semantics === 'query') {
    return { kind: 'failed', code: 'FORGE_INTERNAL', message, retryable: false }
  }
  return unknownOutcome(undefined, message)
}

/**
 * The invocation a failed dispatch response named, when the call may have been dispatched:
 * any response but a refusal before dispatch. Such a call is followed to its end.
 */
export function receiptInvocationId(error: unknown): string | undefined {
  if (!(error instanceof GatewayRequestError) || error.invocationId === undefined) return undefined
  const code = readError(error.body).code
  if (code !== undefined && REFUSAL_CODES.has(code)) return undefined
  return error.invocationId
}

/** Outcome of a call followed through the invocation its failed dispatch named: an unknown outcome in that response wins. */
export function receiptOutcome(error: unknown, followed: ToolOutcome): ToolOutcome {
  const fields = readError(error instanceof GatewayRequestError ? error.body : undefined)
  if (fields.code !== undefined && fields.code.includes('OUTCOME_UNKNOWN')) {
    return unknownOutcome(fields.code, fields.message ?? errorText(error))
  }
  return followed
}

/** Words for a failed request that never include the response text: the Gateway's own message, or the request and its HTTP status. */
export function errorText(error: unknown): string {
  if (error instanceof GatewayRequestError) {
    if (error.body?.message !== undefined) return error.body.message
    return explanationOf(error)
  }
  if (error instanceof ForgeError) return stripCodePrefix(error)
  if (error instanceof Error) return error.message
  return String(error)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function readError(value: unknown): ErrorFields {
  const record = asRecord(value)
  if (record === undefined) return { retryable: false }
  const fields: { code?: string; message?: string; retryable: boolean; details?: unknown } = {
    retryable: record['retryable'] === true,
  }
  if (typeof record['code'] === 'string') fields.code = record['code']
  if (typeof record['message'] === 'string') fields.message = record['message']
  if (record['details'] !== undefined) fields.details = record['details']
  return fields
}

function outcomeUnknownError(errors: readonly unknown[]): ErrorFields | undefined {
  for (const error of errors) {
    const fields = readError(error)
    if (fields.code !== undefined && fields.code.includes('OUTCOME_UNKNOWN')) return fields
  }
  return undefined
}

function outputsOf(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? {}
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
}

function failedOutcome(fields: ErrorFields, message: string): ToolOutcome {
  return {
    kind: 'failed',
    ...(fields.code === undefined ? {} : { code: fields.code }),
    message,
    retryable: fields.retryable,
    ...(fields.details === undefined ? {} : { details: fields.details }),
  }
}

function failedFromBody(fields: ErrorFields, explanation: string): ToolOutcome {
  return failedOutcome({ ...fields, code: fields.code ?? 'FORGE_GATEWAY_UNREACHABLE' }, fields.message ?? explanation)
}

function unknownOutcome(code: string | undefined, message: string): ToolOutcome {
  return { kind: 'unknown', ...(code === undefined ? {} : { code }), message }
}

function stripCodePrefix(error: ForgeError): string {
  const prefix = `${error.code}: `
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
}

function explanationOf(error: GatewayRequestError): string {
  if (error.httpStatus !== undefined) {
    return `${error.request ?? ''}: HTTP ${error.httpStatus}`
  }
  return stripCodePrefix(error)
}
