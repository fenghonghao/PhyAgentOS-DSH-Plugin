import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolExecutionOutcome, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ForgeError, type CodeCallRecord, type CodeRunResult, type ForgeOperations } from '@x-era/forge-core'

import { saveImages } from './images.js'

export const CODE_TOOL_DESCRIPTION = 'Run Python in a persistent session that belongs to this conversation: variables, imports and functions stay between calls; other conversations have their own. The session calls the tools that running Forge 2 skills expose through their Gateway, the same tools as forge_tool_call; start a skill with forge_runtime_start first. forge.skills() lists the running skills; s = forge.skill(name) returns a handle; print(s) lists its tools; help(s.<tool_id>) shows one tool\'s parameters. s.<tool_id>(**arguments) or s.call(tool_id, **arguments) invokes a tool, waits until it has finished and returns its outputs unchanged, so check any status field the tool documents. s.start(tool_id, **arguments) returns a Call at once: start several to run them at the same time, then call.wait(timeout=None) for the outputs, call.cancel() to stop one, call.done() to check; a Call stays usable in later forge_code calls. Start a session tool that never ends by itself with start() and cancel it when done. A tool that fails raises ToolError (code, message, retryable, details, invocation_id); OutcomeUnknown (the result could not be confirmed) and ToolStopped (the call stopped before it finished, whether the skill or the Gateway stopped it or it was cancelled, for example by call.cancel() or a stop) are subclasses. Catch them or let them end the code. When the user stops the call or the time limit is reached, the code receives KeyboardInterrupt and the running calls are cancelled. When the code fails or a tool call does not succeed, the result lists every tool call with its outcome, including errors the code caught. An image in tool outputs is an Image object: pass it to another tool, or call show(x) to see it. Only images passed to show(x) are returned, whether a tool produced them or the code did; a final expression echoes text only. The session has its own virtual environment: install a package with subprocess.run([sys.executable, "-m", "pip", "install", name]). Returns what the code wrote, the value of a final expression and any error; what background threads or processes wrote after an earlier call ended comes first, under its own heading. reset=true restarts this conversation\'s session, cancels its running calls and clears its variables. May move real hardware.'

/** What forge_code returns to DSH: text for the model, an optional failure code and saved images. */
interface CodeToolResult {
  readonly ok: boolean
  readonly text: string
  readonly code?: string
  readonly images?: readonly ImageAttachmentRef[]
}

/** The lines of one call record: its own line, then the error line of a call that did not succeed. */
function callLines(call: CodeCallRecord, index: number): string[] {
  let line = `${index}. ${call.skill} ${call.tool} ${call.status} ${call.elapsedMs} ms`
  if (call.invocationId !== undefined) line += ` invocation ${call.invocationId}`
  if (call.cancelRequested === true) line += ' cancel requested'
  if (call.startedEarlier === true) line += ' started earlier'
  line += ` args ${JSON.stringify(call.arguments)}`
  const lines = [line]
  if (call.status === 'failed' || call.status === 'stopped' || call.status === 'unknown') {
    let error = '   error '
    if (call.code !== undefined) error += `${call.code}: `
    error += call.message ?? ''
    if (call.retryable === true) error += ' [retryable]'
    if (call.details !== undefined) error += ` details ${JSON.stringify(call.details)}`
    lines.push(error)
  }
  return lines
}

/** Whether this run needs its call record: the code failed or was stopped, or a call did not succeed. */
function needsCallRecord(result: CodeRunResult): boolean {
  if (result.calls.length === 0) return false
  return !result.ok
    || result.interrupted !== undefined
    || result.calls.some(call => call.status !== 'succeeded' || call.cancelRequested === true)
}

/** Text without its final newline. */
function withoutFinalNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

/** The text of a forge_code result: earlier output, output, error, notes, the call record when it is needed, the images. */
export function formatCodeResult(result: CodeRunResult, imageError?: string): string {
  const parts: string[] = []
  const output = withoutFinalNewline(result.output)
  const late = withoutFinalNewline(result.lateOutput ?? '')
  if (late.length > 0) {
    parts.push('[written after the previous code ended]', late)
    if (output.length > 0) parts.push('[written by this code]')
  }
  if (output.length > 0) parts.push(output)
  if (result.error !== undefined) parts.push(result.error)
  if (result.interrupted === 'timeout') parts.push('[stopped: the time limit was reached]')
  if (result.interrupted === 'aborted') parts.push('[stopped: the call was cancelled]')
  if (result.ended) parts.push('[the Python session ended; its variables are gone]')
  if (result.variablesLost) parts.push('[the Python session was restarted before this code; earlier variables are gone]')
  if (needsCallRecord(result)) {
    parts.push('[calls]')
    for (const [index, call] of result.calls.entries()) parts.push(...callLines(call, index + 1))
  }
  if (imageError !== undefined) {
    parts.push(`[images not shown: ${imageError}]`)
  } else if (result.images.length > 0) {
    parts.push(`[images] ${result.images.map((image, index) => `${index + 1}: ${image.name}`).join('; ')}`)
  }
  return parts.length === 0 ? '(no output)' : parts.join('\n')
}

/** Register forge_code; returns its disposer. */
export function registerCodeTool(ctx: Context, operations: ForgeOperations): () => void {
  const results = new Map<string, CodeToolResult>()
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args: unknown, value: CodeToolResult): ContentBlock[] => [
      { type: 'text', text: value.text },
      ...(value.images ?? []).map(attachment => ({ type: 'image' as const, attachment })),
    ],
  }

  return ctx.tools.register(defineTool({
    name: 'forge_code',
    description: CODE_TOOL_DESCRIPTION,
    parameters: {
      code: { type: 'string', required: true, description: 'Python source to run in the session' },
      reset: { type: 'boolean', description: 'Restart the session of this conversation first: running calls are cancelled and every variable is lost' },
      timeout_ms: { type: 'integer', description: 'Time limit for this code in milliseconds (default 300000)' },
    },
    output,
    presentCall: (args: { code: string }) => ({ card: 'generic', kind: 'execute', title: 'forge_code', rawInput: args.code }),
    async execute(
      args: { code: string; reset?: boolean; timeout_ms?: number },
      exec: ToolRunContext,
    ): Promise<CodeToolResult> {
      const session = exec.agent?.id ?? 'default'
      const key = `${session}:${exec.callId}`
      try {
        const result = await operations.codeRun(session, args.code, {
          reset: args.reset === true,
          ...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms }),
          signal: exec.signal,
        })
        const saved = result.images.length === 0 ? undefined : await saveImages(ctx, result.images)
        const value: CodeToolResult = {
          ok: result.ok,
          text: formatCodeResult(result, saved !== undefined && 'imageError' in saved ? saved.imageError : undefined),
          ...(saved !== undefined && 'images' in saved ? { images: saved.images } : {}),
        }
        results.set(key, value)
        return value
      } catch (error) {
        const value: CodeToolResult = error instanceof ForgeError
          ? { ok: false, code: error.code, text: error.message }
          : { ok: false, code: 'FORGE_INTERNAL', text: (error as Error).message }
        results.set(key, value)
        return value
      }
    },
    finalizeContent(exec: ToolRunContext, result: ToolExecutionOutcome): ContentBlock[] | undefined {
      const key = `${exec.agent?.id ?? 'default'}:${exec.callId}`
      const value = results.get(key)
      results.delete(key)
      if (result.error?.info?.code !== 'ABORTED' || value === undefined) return undefined
      return output.render(undefined, value)
    },
  }))
}

/** End the Python session of a conversation when DSH disposes its agent; returns the disposer. */
export function endSessionsWithAgents(ctx: Context, operations: Pick<ForgeOperations, 'codeDispose'>): () => void {
  return ctx.on('agent/disposed', ({ agent }: { readonly agent: { readonly id: string } }) => {
    void operations.codeDispose(agent.id)
  })
}
