# forge_code Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 Forge 的 DSH 插件加一个工具 `forge_code`：模型提交的 Python 在所属对话的持久会话里执行，能调用正在运行的 skill 通过 Gateway 暴露的工具，也能同时发出多个调用再分别等结果。

**Architecture:** 核心层新增一个 Python 内核进程（`kernel.py`）和管理它的 `CodeKernel`（`kernel.ts`）。两者通过一对专用管道按行交换 JSON，内核的输出走另一根管道；每个 DSH 对话一个内核。内核只跑代码，代码里的每次工具调用都交回核心层：`ForgeOperations` 用现有的 `toolCall` 和 `invocationWait` 完成调用，判定为成功、失败、已停止或未知，记进调用记录，再答复内核。`start` 发出的调用由核心层在后台等。DSH 壳只注册 `forge_code`，把文字、调用记录和 `show()` 过的图片交给 DSH；用户中止时用 `finalizeContent` 补回。

**Tech Stack:** TypeScript 5.9（NodeNext，Node ≥ 22）、Python ≥ 3.10 标准库、`node:test`。

**Spec:** `docs/forge-code-design.md`

## Global Constraints

- 分支：从 `feature/tool-call-images` 切出 `feature/forge-code`（`forge_code` 要复用那个分支里的存图代码），在它上面开发。不推送。每个任务结束提交一次。
- 提交信息用英文：标题写成 `type(scope): description`，正文一两句说明为什么，最后一行是执行时会话要求的 `Co-Authored-By` 署名行。
- `docs/forge-code-design.md`、本文件、`docs/forge-tool-images-design.md` 不提交。
- 宿主基线 DSH 0.2.2-rc.1。只用它已有的接口：`defineTool` 的 `execute(args, exec)`、`exec.signal`、`exec.agent`、`exec.callId`、`output.render`、`presentCall`、`finalizeContent`，`ctx.get('attachments').saveImages()`，`ctx.on('agent/disposed')`。
- 只支持 Forge 2 的 skill。
- 能力放 `packages/core`，`packages/skill` 只做适配。`packages/cli`、`packages/mcp` 不改。
- 现有工具的行为不变：`forge_tool_call`、`forge_invocation_wait`、`forge_invocation_read`。下面新增的客户端选项只有 `forge_code` 用。
- 不做安全检查（用户定）：不拦截模型代码里的后续调用，不加动作锁，不限制 `try`/`except`/`finally`；停止和取消尽力而为；失败信息完整交给模型。
- `kernel.py` 只用标准库，要能在 Python 3.10 上运行。
- 不加配置项。不给图片数量和输出长度设上限。`timeout_ms` 默认 300000，没有上限。
- 代码注释、工具描述、提示词用英文，只描述行为。不留调试输出。不为测试加环境变量、参数或分支；测试要替换的东西，在测试里对实例打补丁（现有测试就是这样替换 `runtimeStatus` 的）。
- 代码风格同仓库：无分号、两格缩进、单引号、导入带 `.js` 后缀、公开的函数和类型带一句英文说明。
- 内核的测试用系统的 `python3`。本机和 CI 的 `python3` 都没有 numpy，任务 5 里要 numpy 的那条测试会显示为 skipped。
- 测试只用假 Gateway，不连任何真实的机器人或仿真。
- 本机 `corepack pnpm` 跑不起来。构建和测试用下面两条，等价于 `pnpm build` 和 `pnpm test`：

```bash
# 构建。任务 1、2 时还没有 kernel.py，去掉 "&& cp src/kernel.py lib/kernel.py"
(cd packages/core && ../../node_modules/.bin/tsc -p . && cp src/kernel.py lib/kernel.py) \
  && (cd packages/skill && ../../node_modules/.bin/tsc -p . && node ../../scripts/build-client.mjs)
# 测试
node --test tests/*.test.mjs
```

## Review Focus

设计没有逐条写明、但真用起来最容易碰到的五种情况。每一条都在所属任务里有对应的测试。

1. 代码里启动的子进程（比如 `pip install`）和底层库直接写标准输出的内容。应当出现在结果里，否则装包失败时模型什么都看不到。任务 3。
2. 模型把 numpy 的数值、数组或算出来的 NaN 当参数传给工具。数值和数组应当自动变成普通的数字和列表；NaN 应当得到一个明确的 Python 错误，工具不被调用，会话不受影响。任务 4。
3. 模型贴进来一段带 `if __name__ == "__main__":` 的脚本。这一段应当执行。任务 3。
4. skill 在两次调用之间被停掉。旧句柄上的调用应当抛可以接住的 `ToolError`，而不是“结果未知”。任务 7。
5. Python 进程在代码执行中途死掉（`os._exit`，或底层库崩溃），包括正在等工具答复的时候。这次调用应当正常返回，崩溃前的输出还在；正在执行的动作被请求取消，有了结果才返回；插件本身不受影响；下一次自动重启并提示变量没有了。任务 3、任务 4。

## 文件一览

| 文件 | 新建或修改 | 负责什么 |
|---|---|---|
| `packages/core/src/tool-outcome.ts` | 新建 | 把 Gateway 的返回判定为成功、失败、已停止、未知 |
| `packages/core/src/tool-client.ts` | 修改 | 请求失败时带上 HTTP 状态码和 Gateway 的错误对象；发调用时可以带上已知的工具信息、不设客户端时限；等待可以被取消，事件流用不了时可以改为轮询 |
| `packages/core/src/kernel.py` | 新建 | Python 内核 |
| `packages/core/src/kernel.ts` | 新建 | 内核进程的启停、通信、收集输出、排队、中断 |
| `packages/core/src/images.ts` | 修改 | 新增 `summarizeImages`，给调用记录用 |
| `packages/core/src/bootstrap.ts` | 修改 | 创建内核的虚拟环境 |
| `packages/core/src/operations.ts` | 修改 | 按对话管理内核和 `start` 发出的调用：`codeRun`、`codePython`、`codeDispose`；调用记录；`toolCall`、`invocationWait` 的新选项 |
| `packages/core/src/index.ts` | 修改 | 导出 |
| `packages/core/package.json`、`scripts/verify-release.mjs` | 修改 | 把 `kernel.py` 带进 `lib/` 和发布包 |
| `packages/skill/src/images.ts` | 修改 | 拆出 `saveImages` |
| `packages/skill/src/code.ts` | 新建 | `forge_code` 的定义、结果排版、`finalizeContent`、对话结束时结束内核 |
| `packages/skill/src/tools.ts`、`index.ts` | 修改 | 注册工具；监听对话结束；卸载时结束所有内核 |
| `packages/skill/src/usage.ts`、`development.ts` | 修改 | 提示词和内置指南 |
| `types/shims.d.ts` | 修改 | 宿主接口的声明 |
| `docs/usage.md`、`docs/usage_en.md`、`README.md`、`README_zh.md`、`docs/security.md`、`docs/skill-development.md` | 修改 | 用户文档 |
| `tests/support/gateway.mjs`、`tests/support/kernel.mjs`、`tests/support/code.mjs` | 新建 | 测试用的假 Gateway、内核启动器、带假 Gateway 的 `ForgeOperations` |
| `tests/tool-outcome.test.mjs`、`wait.test.mjs`、`kernel.test.mjs`、`kernel-forge.test.mjs`、`kernel-images.test.mjs`、`code-venv.test.mjs`、`code-run.test.mjs`、`code-start.test.mjs`、`code-tool.test.mjs` | 新建 | 各任务的测试 |
| `tests/usage.test.mjs`、`tests/bootstrap.test.mjs`、`tests/sse-wait.test.mjs` | 修改 | 伪造的插件上下文加 `on`；`usage.test.mjs` 加提示词的断言 |

---

### Task 1: 判定 Gateway 的返回

**Files:**
- Create: `packages/core/src/tool-outcome.ts`
- Modify: `packages/core/src/tool-client.ts`（`request()` 的两处 `throw`）、`packages/core/src/index.ts`
- Test: `tests/tool-outcome.test.mjs`

**Interfaces:**
- Consumes: `ForgeError`（`errors.ts`）、`WaitInvocationResult`（`tool-client.ts`）。
- Produces:

```ts
// tool-client.ts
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
  constructor(message: string, readonly httpStatus?: number, readonly body?: GatewayErrorBody, readonly request?: string)   // code: 'FORGE_GATEWAY_UNREACHABLE'
}

// tool-outcome.ts
export type ToolOutcome =
  | { readonly kind: 'succeeded'; readonly outputs: Record<string, unknown> }
  | { readonly kind: 'failed'; readonly code?: string; readonly message: string; readonly retryable: boolean; readonly details?: unknown }
  | { readonly kind: 'stopped'; readonly message: string }
  | { readonly kind: 'unknown'; readonly code?: string; readonly message: string }

/** Outcome of a call answered in the dispatch response: what `toolCall(..., { wait: false })` returned for a query. */
export function queryOutcome(dispatched: Record<string, unknown>): ToolOutcome
/** Outcome of an action or session after waiting for it. */
export function invocationOutcome(waited: WaitInvocationResult): ToolOutcome
/** Outcome when dispatching threw. `semantics` is the tool's declared semantics, when known. */
export function dispatchErrorOutcome(error: unknown, semantics: string | undefined): ToolOutcome
/** Words for a failed request that never include the response text: the Gateway's own message, or the request and its HTTP status. */
export function errorText(error: unknown): string
```

- [ ] **Step 1: 准备分支，确认基线**

```bash
git switch -c feature/forge-code feature/tool-call-images
(cd packages/core && ../../node_modules/.bin/tsc -p .) && (cd packages/skill && ../../node_modules/.bin/tsc -p . && node ../../scripts/build-client.mjs)
node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail)"
```

Expected: `# pass 131`、`# fail 0`。

- [ ] **Step 2: 写失败的测试** `tests/tool-outcome.test.mjs`

帮手：`query(response, top)` 生成 `toolCall(…, { wait: false })` 对查询的返回（`{ ok: true, httpStatus: 200, waited: false, data: { ok: true, data: { response }, ...top } }`）；`waited(over)` 生成一个成功的 `WaitInvocationResult`（`phase: 'completed'`、`terminal: true`、结果为 `{ status: 'succeeded', outputs: { held: true } }`），`over` 覆盖其中的字段；`failure` 为 `{ code: 'TARGET_NOT_FOUND', message: 'no cup', retryable: true, details: { seen: 0 } }`。

| 测试名 | 断言 |
|---|---|
| `a query succeeds only when its outcome is completed and its result status is succeeded` | `completed` 加 `succeeded` → `{ kind: 'succeeded', outputs: { n: 1 } }`；`result.status` 为 `completed` → `failed`；`result.status` 为 `failed`、带 `failure` → `failed`，四个字段原样带出；`outcome: 'rejected'`、`error: { code: 'RESOURCE_BUSY', message: 'busy' }` → `{ kind: 'failed', code: 'RESOURCE_BUSY', message: 'busy', retryable: false }`；没有 `result` → `failed`；顶层 `ok: false` → `failed`；`result.error` 的错误码 `OUTCOME_UNKNOWN` → `unknown`；`result.error` 是可重试的失败、`response.error` 的错误码却是 `OUTCOME_UNKNOWN` → `unknown` |
| `an invocation is judged by its phase and result status, never by its outputs` | 成功的 → `{ kind: 'succeeded', outputs: { held: true } }`；`status: 'succeeded'` 而 `outputs` 里有 `error_code: 'EXECUTION_TIMED_OUT'`、`reached_goal: false` → 仍是 `succeeded`，`outputs` 原样；`result.status` 为 `completed` → `unknown`；`phase: 'failed'`、结果带 `failure` → `failed`，四个字段原样；结果为 `null`、`phase: 'failed'`、状态里有 `error` → `unknown`，`code` 取状态里的错误；`phase` 为 `cancelled`、`stopped`，或 `result.status` 为 `cancelled` → `stopped`；`phase: 'unknown'` → `unknown`；`terminal: false`、`timedOut: true` → `unknown`；`terminal: false`、`cancelRequested: true` → `unknown`，`message` 含 `not confirmed`；结果为 `null`、`phase: 'completed'` → `unknown`；结果为 `null` 但状态里有 `result: { status: 'succeeded', outputs: { a: 1 } }` → `{ kind: 'succeeded', outputs: { a: 1 } }`；结果的错误码 `OUTCOME_UNKNOWN` → `unknown`；结果是 `failed`、`retryable: true`，状态里的错误码却是 `OUTCOME_UNKNOWN` → `unknown` |
| `a failed dispatch is unknown for an action unless the gateway refused it, and keeps the gateway error` | 对 `action`：400 带 `{ code: 'INVALID_ARGUMENT', message: 'bad arguments', details: { field: 'xyz' } }` → `{ kind: 'failed', code: 'INVALID_ARGUMENT', message: 'bad arguments', retryable: false, details: { field: 'xyz' } }`；409 带 `{ code: 'OUTCOME_UNKNOWN', message: 'lost track' }` → `{ kind: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'lost track' }`；503 带 `{ code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true }` → `{ kind: 'failed', code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true }`；400 没有 body（`new GatewayRequestError('POST /x: HTTP 400 {"raw":"…"}', 400, undefined, 'POST /x')`）→ `{ kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: 'POST /x: HTTP 400', retryable: false }`，响应正文不进 `message`；503 没有 body → `unknown`。没有响应（`'/x: fetch failed'`）：对 `session` 和类别未知时 → `unknown`，对 `query` → `{ kind: 'failed', code: 'FORGE_GATEWAY_UNREACHABLE', message: '/x: fetch failed', retryable: true }`；查询 404 → `retryable: false`。`ForgeError('FORGE_RUNTIME_STALE', 'skill "a" has no healthy runtime')` → `{ kind: 'failed', code: 'FORGE_RUNTIME_STALE', message: 'skill "a" has no healthy runtime', retryable: false }`。`Error('boom')` 对 action → `unknown`，对 query → `{ kind: 'failed', code: 'FORGE_INTERNAL', message: 'boom', retryable: false }`。`errorText` 对那个 400 没有 body 的错误是 `'POST /x: HTTP 400'`，对带 body 的是 body 的 `message` |
| `a refusal keeps the HTTP status and the gateway error object; an unreachable gateway has neither` | 本地 HTTP 服务对任何请求回 400 和 `{ ok: false, error: { code: 'INVALID_ARGUMENT', message: 'bad', retryable: false, details: { field: 'xyz' } } }`：`client.invocation('inv-1')` 以 `GatewayRequestError` 拒绝，`httpStatus` 为 400，`code` 为 `FORGE_GATEWAY_UNREACHABLE`，`body.code` 为 `INVALID_ARGUMENT`，`body.details.field` 为 `xyz`。连 `http://127.0.0.1:1` 时，`httpStatus` 和 `body` 都是 `undefined` |

- [ ] **Step 3: 运行，确认失败**

Run: 构建（无 `cp`），然后 `node --test tests/tool-outcome.test.mjs`
Expected: FAIL，`does not provide an export named 'GatewayRequestError'`。

- [ ] **Step 4: 实现**

`tool-client.ts`：

- 加 `GatewayErrorBody` 和 `GatewayRequestError`。
- `request()` 里的两处 `throw new ForgeError('FORGE_GATEWAY_UNREACHABLE', …)` 改成抛 `GatewayRequestError`。第二处（`!response.ok`）带上 `response.status` 和 `` `${method} ${path}` ``；响应 JSON 的顶层 `error` 是对象时，取其中的 `code`（字符串才取）、`message`（字符串才取）、`retryable`（布尔才取）、`details`（有就取）作为 `body`。异常的 `message` 写法不变。
- 文件里其它的 `ForgeError` 不动。

`tool-outcome.ts` 的共同规则：

- 成功状态只有 `succeeded`。
- 读一个错误对象：`code`（是字符串才取）、`message`（是字符串才取）、`retryable`（只有 `true` 才算可重试）、`details`（有才带）。结果对象里只放有值的字段。
- 协议层任何一处的错误码含 `OUTCOME_UNKNOWN`，就判 `unknown`，带上那个错误的 `code` 和 `message`。这一条在下面各表之前检查。查询看 `payload.error`、`response.error`、`response.result.error`；动作和会话看 `waited.status.data.error` 和结果的 `error`（下面的 `res.error`）。不看 `outputs`。
- `outputs` 不是对象时用 `{}`。

`queryOutcome(dispatched)`。记 `payload = dispatched.data`，`response = (payload.data ?? payload).response`（与 `toolCall` 取 `outputs` 的写法相同）：

| 条件，按顺序 | 结果 |
|---|---|
| `dispatched.ok === false` 或 `payload.ok === false` | `failed`。错误取自 `payload.error`；没有 `message` 时用 `payload.message`，再没有用 `'the gateway rejected the call'` |
| `response` 不是对象 | `failed`，`'the gateway response has no data.response'` |
| `response.outcome !== 'completed'` | `failed`。错误取自 `response.error`；没有 `message` 时用 `` `the call outcome is ${outcome}` `` |
| `response.result.status === 'succeeded'` | `succeeded`，`outputs` 取 `response.result.outputs` |
| 其它 | `failed`。错误取自 `response.result.error`；没有 `message` 时用 `` `the result status is ${status}` `` |

`invocationOutcome(waited)`。记 `res` 为 `waited.result.data.result`（仅当 `waited.result.data.status === 'available'`），取不到时退回 `waited.status.data.result`；`id` 是 `waited.invocationId`：

| 条件，按顺序 | 结果 |
|---|---|
| `!waited.terminal` 且 `waited.cancelRequested` | `unknown`，`` `cancellation of ${id} was not confirmed` `` |
| `!waited.terminal` | `unknown`，`` `invocation ${id} did not reach a terminal phase` `` |
| `phase === 'unknown'` | `unknown`，`` `the outcome of invocation ${id} is unknown` `` |
| `phase` 是 `cancelled` 或 `stopped` | `stopped`，`` `invocation ${id} was ${phase}` `` |
| `res.status` 是 `cancelled` 或 `stopped` | `stopped`，`` `invocation ${id} was ${res.status}` `` |
| `res` 取不到 | `unknown`，`` `invocation ${id} has no retained result` ``。`phase === 'failed'` 且状态里有错误时，`code` 取那个错误的 `code`，`message` 写成 `` `invocation ${id} failed without a retained result: <错误的 message>` `` |
| `res.status === 'succeeded'` | `succeeded`，`outputs` 取 `res.outputs` |
| `res.status === 'failed'` | `failed`。错误取自 `res.error`；没有 `message` 时用 `` `invocation ${id} failed` `` |
| 其它 | `unknown`，`` `invocation ${id} ended with result status ${res.status}` `` |

`dispatchErrorOutcome(error, semantics)`。`ForgeError` 的 `message` 以 `"<code>: "` 开头，下表说的“说明文字”：有 `httpStatus` 时是 `` `${request}: HTTP ${httpStatus}` ``，不带响应正文（正文可能含图片的 base64）；没有响应时是 `message` 去掉这个前缀之后的部分。“取自 `body`”指 `code`、`message`、`retryable`、`details` 都从 `body` 取（`retryable` 只有 `true` 才算），缺 `code` 时用 `FORGE_GATEWAY_UNREACHABLE`，缺 `message` 时用说明文字：

| 条件，按顺序 | 结果 |
|---|---|
| `GatewayRequestError`，`body.code` 含 `OUTCOME_UNKNOWN` | `unknown`，`code` 取 `body.code`，`message` 取 `body.message`，没有就用说明文字 |
| `GatewayRequestError`，`body.code` 是 `FORGE_TOOL_GATEWAY_BUSY`、`FORGE_TOOL_ACTION_ADMISSION_REJECTED`、`FORGE_TOOL_ENDPOINT_UNKNOWN`、`FORGE_TOOL_OPERATION_NOT_FOUND`、`FORGE_TOOL_ENDPOINT_UNAVAILABLE` 之一（不管状态码） | `failed`，取自 `body` |
| `GatewayRequestError`，`semantics === 'query'` | `failed`。有 `body` 时取自 `body`；没有 `body` 时 `code: 'FORGE_GATEWAY_UNREACHABLE'`，`retryable` 为 `httpStatus === undefined \|\| httpStatus >= 500` |
| `GatewayRequestError`，`httpStatus` 在 400 到 499 | `failed`。有 `body` 时取自 `body`；没有 `body` 时 `code: 'FORGE_GATEWAY_UNREACHABLE'`，`retryable: false` |
| `GatewayRequestError`，其它 | `unknown`，`message` 是说明文字 |
| 其它 `ForgeError` | `failed`，`code` 取它的 `code`，`retryable: false` |
| 其它，`semantics === 'query'` | `failed`，`code: 'FORGE_INTERNAL'`，`retryable: false` |
| 其它 | `unknown` |

`errorText(error)`：`GatewayRequestError` 有 `body.message` 时用它，否则用上面的说明文字；其它 `ForgeError` 用去掉 `"<code>: "` 前缀的 `message`；其它异常用 `message`。`dispatchErrorOutcome` 里的说明文字就由它给出；任务 7、8 等待动作时出的异常也用它，响应正文因此不会进入任何错误文字。

`index.ts` 导出 `GatewayRequestError`、`GatewayErrorBody`、四个函数和 `ToolOutcome`。

- [ ] **Step 5: 运行，确认通过**

Run: 构建（无 `cp`），然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail)"`
Expected: `# pass 135`、`# fail 0`。

- [ ] **Step 6: 提交**

```bash
git add packages/core/src/tool-outcome.ts packages/core/src/tool-client.ts packages/core/src/index.ts tests/tool-outcome.test.mjs
git commit -m "feat(core): classify gateway tool results as succeeded, failed, stopped or unknown"
```

---

### Task 2: 发调用和等结果的新选项

**Files:**
- Modify: `packages/core/src/tool-client.ts`（`invoke`、`request`、`WaitInvocationOptions`、`WaitInvocationResult`、`waitInvocation`、`finalizeWait`）、`packages/core/src/operations.ts`（`ToolCallOptions`、`toolCall`、`invocationWait`）、`packages/core/src/index.ts`
- Create: `tests/support/gateway.mjs`
- Test: `tests/wait.test.mjs`

**Interfaces:**
- Produces:

```ts
// tool-client.ts
export interface InvokeOptions {
  /** The tool's spec when the caller already has it; the Gateway is then not asked for its tool list. */
  readonly spec?: GatewayTool
  /** Abort the request with this signal instead of the client's time limit; no `timeout_ms` is sent unless `timeoutMs` is given. */
  readonly signal?: AbortSignal
}
invoke(toolId: string, args: Record<string, unknown>, timeoutMs?: number, options?: InvokeOptions): Promise<GatewayResult>
export interface WaitInvocationOptions {
  // 已有字段不变
  /** Aborting it asks the Gateway to cancel the invocation and waits for the stop to be confirmed. */
  readonly signal?: AbortSignal
  /** The whole time allowed after the abort: cancel, stop, confirmation and the result read (default 5000). */
  readonly cancelGraceMs?: number
  /** When set, poll the status at this interval whenever the event stream stops before a terminal phase, until a terminal phase, the timeout or the signal. */
  readonly pollIntervalMs?: number
}
export interface WaitInvocationResult {
  // 已有字段不变
  /** Present when the wait ended because the signal was aborted. */
  readonly cancelRequested?: true
}
// operations.ts
export interface ToolCallOptions {
  // 已有字段不变
  /** Passed to `invoke`. */
  readonly spec?: GatewayTool
  /** Passed to `invoke`. */
  readonly signal?: AbortSignal
}
async invocationWait(
  name: string,
  invocationId: string,
  timeoutMs?: number,
  options?: { readonly signal?: AbortSignal; readonly pollIntervalMs?: number },
): Promise<WaitInvocationResult>
```

- 测试用的假 Gateway，任务 7、8 也用：

```js
// tests/support/gateway.mjs
/**
 * A Gateway on a free local port, closed with the test.
 * `tools` maps a tool id of the form "<endpoint>.<operation>" to
 * { semantics, result?, http?, error?, hang?, durationMs?, acceptAfterMs?, acceptStatus?, noInvocationId?, cancel?, events?, statusAfterCancel?, resultAfterCancel?, stallAfterCancel? }.
 * Returns { url, seen, bodies }: `seen` lists every request as "METHOD /path", in order;
 * `bodies` maps "METHOD /path" to the parsed JSON body of the last such request.
 */
export async function startGateway(t, tools)
```

它的行为：

| 请求 | 回答 |
|---|---|
| `GET /tools` | `{ ok: true, data: { tools: [...] } }`，每项有 `tool_id`、`semantics`、`endpoint_id` 和 `operation`（工具 id 在最后一个点处拆开）、`description: ''`、`input_schema: { type: 'object', properties: {} }` |
| `POST /tools/<endpoint>/<operation>:invoke`（query） | 设了 `http` 就回那个状态码和 `{ ok: false, message: 'refused', error: <error 选项，缺省为 { code: 'REFUSED', message: 'refused by the gateway', retryable: false }> }`。否则过 `durationMs`（设了才等）后回 200，`{ ok: true, data: { endpoint_id, response: { outcome: 'completed', result } } }` |
| `POST /tools/<toolId>:invoke`（action、session） | 设了 `http` 同上。否则 202，`{ ok: true, data: { invocation_id: 'inv-N', phase: 'dispatching' } }`，N 从 1 递增；设了 `acceptAfterMs` 时过这么久才回 202，调用在收到请求时就已经开始。设了 `acceptStatus` 时回执用这个状态码代替 202；设了 `noInvocationId` 时回执里没有 `invocation_id`。之后 `phase` 是 `running`。设了 `hang` 就一直不结束；设了 `durationMs` 就在这么多毫秒后结束；都没设就立刻结束。结束时 `result.status` 为 `succeeded` 则 `phase` 变成 `completed`，否则变成 `failed` |
| `GET /invocations/<id>/events` | `events: false` 时回 404；`events` 是数字时回那个状态码。否则是 SSE：到终态时发一条 `event: executor_completed`（失败时 `executor_failed`，取消时 `cancelled`，停止时 `stopped`），`data` 是 `{ "phase": … }`，然后结束；没到终态就一直开着 |
| `GET /invocations/<id>` | 这个调用收到过取消或停止以后：设了 `stallAfterCancel` 时只发响应头、不发正文；设了 `statusAfterCancel` 时回那个状态码。否则 `{ ok: true, data: { invocation_id, phase } }` |
| `GET /invocations/<id>/result` | 这个调用收到过取消或停止以后：设了 `stallAfterCancel` 时只发响应头、不发正文；设了 `resultAfterCancel` 时回那个状态码。否则终态时 `{ ok: true, data: { invocation_id, status: 'available', result } }`，否则 `status: 'pending'` |
| `POST /invocations/<id>/cancel` | `cancel` 是 `'supported'`（默认）：进入 `cancelled`，`result` 变成 `{ status: 'cancelled', outputs: {} }`，回 `{ ok: true, data: { cancel_status: 'accepted' } }`。`'unsupported'`：回 `{ ok: true, data: { cancel_status: 'unsupported' } }`。`'ignored'`：回 accepted 但什么都不变 |
| `POST /invocations/<id>/stop` | 进入 `stopped`，`result` 变成 `{ status: 'stopped', outputs: {} }` |

`result` 可以是对象，也可以是接收 `arguments` 的函数；缺省是 `{ status: 'succeeded', outputs: {} }`。测试结束时关掉服务并断开还开着的连接（`server.close()` 加 `server.closeAllConnections()`，同 `tests/images.test.mjs`），并清掉还没到时的定时器，否则测试进程不退出。

- [ ] **Step 1: 写失败的测试** `tests/wait.test.mjs`

帮手 `dispatchAndWait(t, tool, options, abortAfterMs)`：用 `startGateway` 起一个只有 `base.move`（action，`tool` 覆盖它的选项）的假 Gateway，发出调用，再 `waitInvocation(id, { signal, ...options })`；给了 `abortAfterMs` 就在那时中止 `signal`。返回 `{ gateway, invocationId, waited, elapsedMs }`。

| 测试名 | 条件 | 断言 |
|---|---|---|
| `an aborted wait asks the gateway to cancel and reports the confirmed stop` | `{ hang: true }`，100 ms 后中止 | `cancelRequested` 为 `true`，`terminal` 为 `true`，`timedOut` 为 `false`，`phase` 为 `cancelled`；Gateway 收到 `POST /invocations/<id>/cancel` |
| `a gateway that cannot cancel the invocation is asked to stop it` | `{ hang: true, cancel: 'unsupported' }`，100 ms | `phase` 为 `stopped`；收到 `POST /invocations/<id>/stop` |
| `a cancellation that is not confirmed ends the wait after the grace period` | `{ hang: true, cancel: 'ignored' }`，`cancelGraceMs: 200`，100 ms | `cancelRequested` 为 `true`，`terminal` 为 `false`，耗时 < 2000 ms |
| `a status read that fails after the cancellation still reports that a cancellation was requested` | `{ hang: true, statusAfterCancel: 500 }`，`cancelGraceMs: 200`，100 ms | `cancelRequested` 为 `true`，`terminal` 为 `false` |
| `without an event stream, pollIntervalMs keeps the wait going until the action ends` | `{ events: false, durationMs: 300 }`，`pollIntervalMs: 50`，`timeoutMs: 5000` | `terminal` 为 `true`，`phase` 为 `completed` |
| `an event stream that fails with HTTP 500 also falls back to polling` | `{ events: 500, durationMs: 300 }`，同上 | 同上 |
| `polling still cancels when the signal is aborted` | `{ events: false, hang: true }`，`pollIntervalMs: 50`，150 ms | `phase` 为 `cancelled`；收到 cancel |
| `invoke with a known spec skips GET /tools; with a signal it sends no timeout_ms and has no client time limit` | 只有 `camera.look`（query，`durationMs: 300`）；`new ForgeToolClient(url, 100)`；`invoke('camera.look', {}, undefined, { spec, signal })`，`spec` 为 `{ toolId: 'camera.look', semantics: 'query', endpointId: 'camera', operation: 'look', raw: undefined }` | `httpStatus` 为 200；没有 `GET /tools`；请求体里没有 `timeout_ms`；不带选项再调一次，以 `httpStatus === undefined` 的错误拒绝（100 ms 的客户端时限） |
| `reads that hang after the cancellation do not stretch the grace period` | `{ hang: true, stallAfterCancel: true }`，`cancelGraceMs: 200`，100 ms | 耗时 < 1500 ms；`cancelRequested` 为 `true`，`terminal` 为 `false` |
| `a terminal phase seen after the cancellation is kept when reading the result fails` | `{ durationMs: 150, cancel: 'ignored', resultAfterCancel: 500 }`，100 ms | `phase` 为 `completed`，`terminal` 为 `true`，`cancelRequested` 为 `true` |
| `ForgeOperations.invocationWait passes the signal and the polling interval on` | `base.move` 为 `{ hang: true, events: false }`；`operations.runtimeStatus` 换成返回 `{ status: 'healthy', gatewayUrl }`；`toolCall('demo', 'base.move', {}, { wait: false })` 后 `invocationWait('demo', id, 60000, { signal: AbortSignal.timeout(150), pollIntervalMs: 50 })` | `phase` 为 `cancelled` |

- [ ] **Step 2: 运行，确认失败**

Run: 构建（无 `cp`），然后 `node --test tests/wait.test.mjs`
Expected: FAIL。第一个测试停在 `cancelRequested` 的断言上（现在中止被当成超时，`cancelRequested` 是 `undefined`）。

- [ ] **Step 3: 实现**

`tool-client.ts`：

- 私有的 `request(method, path, body?, options?)` 接受可选的 `timeoutMs`（单次时限，缺省仍是 `this.timeoutMs`）和 `signal`。给了 `signal` 时只用它，不加客户端时限。
- `invoke(toolId, args, timeoutMs?, options?)`：
  - 有 `options.spec` 就用它决定走查询还是动作的路径，不调 `this.spec()`；
  - 有 `options.signal` 时请求用这个 `signal`，请求体里只在给了 `timeoutMs` 时才写 `timeout_ms`；
  - 都没给时与现在完全相同。
- `waitInvocation` 的中止：
  - 每次 `fetch` 的信号，有 `options.signal` 时用 `AbortSignal.any([AbortSignal.timeout(remaining), options.signal])`，没有时照旧。
  - 循环条件和两处 `catch` 都先看 `options.signal?.aborted`：已中止就跳出，不算超时，也不算一次重连。判断用 `aborted`，不看异常的名字，调用方中止时可以带任意原因。信号进来时就已经中止的，直接跳出。
- `waitInvocation` 的轮询：设了 `pollIntervalMs` 时，事件流阶段只要还没看到终态就要结束，不管是返回、跳出循环还是抛错（`/events` 回 404、405、501，回来的不是事件流，回其它非 2xx，重连次数用完，流正常关闭后仍不是终态），一律改为进入轮询：
  1. 每隔 `pollIntervalMs` 读一次 `GET /invocations/{id}`，直到 `phase` 进入 `TERMINAL_INVOCATION_PHASES`、到了时限，或信号中止；
  2. 两次读之间的等待在信号中止时立刻结束；
  3. 读状态时出错不抛，接着读；只有返回 404 时停止轮询；
  4. 之后照常走下面的取消和 `finalizeWait`；`timedOut` 按时限有没有到来定。
  没设 `pollIntervalMs` 时，这些出口的行为与现在完全相同。
- 跳出等待后，如果 `options.signal?.aborted`：从中止的那一刻起只有一个宽限期（`cancelGraceMs ?? 5000`），下面每个请求的单次时限都是剩下的时间，用完就立刻返回：
  1. `POST /invocations/{id}/cancel`。`cancel()` 返回的是整个 `GatewayResult`，`cancel_status` 在它的 `data.data.cancel_status`（`data` 是响应的 JSON）；为 `'unsupported'` 时改发 `POST /invocations/{id}/stop`；
  2. 每 100 ms 读一次 `GET /invocations/{id}`，直到 `phase` 进入 `TERMINAL_INVOCATION_PHASES` 或宽限期用完；
  3. 这些请求失败都不抛，接着轮询；
  4. 不调用 `finalizeWait`，不再重读状态：用第 2 步最后读到的状态。`phase` 是 `cancelled` 或 `stopped` 时不读结果；其它终态在剩下的时间里读一次结果，读不到就当没有结果。结果加 `cancelRequested: true`，`timedOut` 为 `false`；一次状态都没读到时 `phase: 'unknown'`、`terminal: false`。已经确认的终态不会因为之后的请求失败变成未知。
- 没有传 `signal` 和 `pollIntervalMs` 时，`waitInvocation` 的行为与现在完全相同。

`operations.ts`：

- `ToolCallOptions` 加 `spec`、`signal`，`toolCall` 发请求时原样交给 `invoke`。
- `invocationWait` 加第四个参数 `options`，把其中的 `signal` 和 `pollIntervalMs` 原样传给 `waitInvocation`。

`index.ts` 导出 `InvokeOptions`。

- [ ] **Step 4: 运行，确认通过**

Run: 构建（无 `cp`），然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail)"`
Expected: `# pass 146`、`# fail 0`。`tests/sse-wait.test.mjs` 里“老 Gateway 没有 `/events` 时退回一次快照”的测试必须仍然通过。

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/tool-client.ts packages/core/src/operations.ts packages/core/src/index.ts tests/support/gateway.mjs tests/wait.test.mjs
git commit -m "feat(core): cancellable, polling invocation waits and invoke options for known specs"
```

---

### Task 3: 内核进程

**Files:**
- Create: `packages/core/src/kernel.py`、`packages/core/src/kernel.ts`、`tests/support/kernel.mjs`
- Modify: `packages/core/src/index.ts`、`packages/core/package.json`、`scripts/verify-release.mjs`
- Test: `tests/kernel.test.mjs`

**Interfaces:**
- Consumes: `ResultImage`（`images.ts`，已有：`{ name: string; contentType: string; data: Uint8Array }`）、`ForgeError`。
- Produces:

```ts
// kernel.ts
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
export type KernelReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: KernelCallError }
/** Answers one request of the running code. `signal` aborts when the code is stopped or the process ends while the request is pending. */
export type KernelDispatch = (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<KernelReply>

export interface CodeKernelOptions {
  /** Interpreter path, or a function that resolves it when the process first starts. */
  readonly python: string | (() => Promise<string>)
  /** Working directory of the process; created when missing. */
  readonly cwd: string
  /** Used from task 4 on. */
  readonly dispatch: KernelDispatch
  /** How long stopped code may take to finish before the process is ended (default 5000). */
  readonly graceMs?: number
}
export interface KernelRunOptions {
  readonly reset?: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}
export interface KernelRunResult {
  readonly ok: boolean
  /** Everything the process and its children wrote while the code ran, then the value of a final expression. */
  readonly output: string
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
/** One persistent Python process. Runs are queued and executed one at a time. */
export class CodeKernel {
  constructor(options: CodeKernelOptions)
  /** Rejects with a ForgeError when the process cannot be started. */
  run(code: string, options?: KernelRunOptions): Promise<KernelRunResult>
  /** Stop the running code, drop queued runs and end the process. The object is not used afterwards. */
  dispose(): Promise<void>
}
```

- 宿主和内核之间的消息。每条一行 JSON。宿主写内核的 fd 3，读内核的 fd 4。内核发出的行只含 ASCII（`json.dumps` 的默认设置，加 `allow_nan=False`）。

| 方向 | 消息 |
|---|---|
| 内核 → 宿主 | `{"op":"ready","pid":N,"python":"3.12.3"}`，启动后一次 |
| 宿主 → 内核 | `{"op":"exec","id":N,"code":"…","marker":"…"}` |
| 内核 → 宿主 | `{"op":"started","id":N}`，开始执行这一段时 |
| 内核 → 宿主 | `{"op":"call","id":K,"method":"…","params":{…}}`；内核看到停止以后发的再加 `"after_stop":true`（任务 4） |
| 宿主 → 内核 | `{"op":"reply","id":K,"ok":true,"value":…}` 或 `{"op":"reply","id":K,"ok":false,"error":{…KernelCallError}}`（任务 4） |
| 内核 → 宿主 | `{"op":"image","name":"…","content_type":"image/png","data":"<base64>"}`（任务 5） |
| 内核 → 宿主 | `{"op":"done","id":N,"error":null}`，`error` 是字符串或 `null` |

- 输出不走上面的消息。内核的 fd 1 是输出管道；`ready` 之前 fd 2 另有一根管道，之后 fd 2 也并进 fd 1。每段代码执行前，内核往 fd 1 写一行 `\x1e<marker> begin <id>\n`；执行后写 `\x1e<marker> end <id>\n`，前面不补换行。`marker` 是 `exec` 里带来的随机串。宿主把两个标记之间的字节当作这段代码的输出。
- 内核一侧供任务 4、5、8 使用：`_send(message)` 发一条消息；`NAMESPACE`，代码的命名空间；`STATE`，见第 4 步。

- [ ] **Step 1: 写测试用的内核启动器** `tests/support/kernel.mjs`

`startKernel(t, dispatch = async () => ({ ok: true, value: null }), options = {})`：在临时目录里建 `new CodeKernel({ python: 'python3', cwd, dispatch, ...options })`，测试结束时 `dispose()` 并删掉目录。任务 4、5 也用它。

- [ ] **Step 2: 写失败的测试** `tests/kernel.test.mjs`

| 测试名 | 断言 |
|---|---|
| `variables, functions and imports stay between cells` | 先 `import math`、`x = 41`、定义 `inc(v)`，下一段 `inc(x) + math.floor(0.5)` → `ok`，输出 `'42\n'`，`variablesLost`、`ended` 为 `false` |
| `the output is what the code printed, then the value of a final expression` | `print("a")\n"b"` → `"a\n'b'\n"`；`None` 和 `x = 1` → `''` |
| `the code runs as __main__: a main guard runs and its classes can be pickled` | 在 `if __name__ == "__main__":` 里 pickle 往返一个代码里定义的类 `Pose` 的实例并打印类名 → `'Pose\n'` |
| `the code can import a module it wrote in the working directory` | 写出 `helper.py`（`VALUE = 7`）后 `import helper\nhelper.VALUE` → `'7\n'` |
| `an exception stops the cell and names only the lines of the cell` | `print("before")\n1 / 0\nprint("after")` → `ok` 为 `false`，输出 `'before\n'`，错误 `'Traceback (cell 1):\n  line 2: 1 / 0\nZeroDivisionError: division by zero'`；第 2 段定义 `half(v)`（第 2 行 `return v / 0`），第 3 段 `half(1)` → `'Traceback (cell 3):\n  line 1: half(1)\n  cell 2 line 2: return v / 0\nZeroDivisionError: division by zero'` |
| `a syntax error runs nothing` | `y = 1\nif:` → `SyntaxError`；下一段 `y` → `NameError` |
| `sys.exit() ends the cell, not the session` | `k = 7` 后 `sys.exit(3)` → 错误含 `SystemExit: 3`；下一段 `k` → `'7\n'` |
| `output of child processes, of C code and of writes to the descriptors belongs to the result, in order` | 依次 `print("one")`、子进程 `print('two')`、`os.write(1, b"three\n")`、`print("four", file=sys.stderr)`、`_ = ctypes.CDLL(None).printf(b"five\n")` → `'one\ntwo\nthree\nfour\nfive\n'` |
| `a child process that writes to /dev/stdout does not wipe what came before` | `print("one")`、`subprocess.run("echo two > /dev/stdout", shell=True)`、`print("three")` → `'one\ntwo\nthree\n'` |
| `non-ASCII text and megabytes of output arrive whole` | `print("乐事薯片")\nprint("x" * 5_000_000)` → 以 `'乐事薯片\nxxx'` 开头，长度 5_000_006 |
| `reset starts a new session and is not reported as a loss` | `z = 1` 后带 `reset` 执行 `z` → `NameError`，`variablesLost` 为 `false`；带 `reset` 的空代码 `ok`，之后空代码输出 `''` |
| `a stop interrupts a busy loop with KeyboardInterrupt and the session lives on` | `q = 5` 后 `while True: pass`，`signal: AbortSignal.timeout(300)` → `ok` 为 `false`，`interrupted` 为 `aborted`，错误匹配 `/^Traceback \(cell 2\):\n  line [12]: .+\nKeyboardInterrupt$/`，`ended` 为 `false`；之后 `q` → `'5\n'` |
| `a time limit interrupts the code, even one reached before the code has started` | `while True: time.sleep(0.01)`，`timeoutMs: 1` → `interrupted` 为 `timeout`，错误以 `KeyboardInterrupt` 结尾，`ended` 为 `false`，`elapsedMs` < 2000 |
| `a time limit larger than a timer can hold is no limit` | `time.sleep(0.2)` 后 `"finished"`，`timeoutMs: 1e13` → 输出 `"'finished'\n"`，没有 `interrupted` |
| `the code can catch the KeyboardInterrupt of a stop and finish` | `try: time.sleep(30)`、`except KeyboardInterrupt: print("caught")`，`timeoutMs: 200` → `ok` 为 `true`，输出 `'caught\n'`，`interrupted` 为 `timeout`，`ended` 为 `false` |
| `a session that ignores the interrupt is ended and the next run says the variables are gone` | `graceMs: 300`；代码把 `SIGINT` 设为 `SIG_IGN` 后死循环，`timeoutMs: 200` → `ended` 为 `true`，`interrupted` 为 `timeout`，错误含 `did not stop`；下一段 `variablesLost` 为 `true`，再下一段为 `false` |
| `a session that dies during a cell keeps the output so far, returns and is restarted` | `print("before")`、`print("tail", end="")` 后 `os._exit(3)` → `ok` 为 `false`，`ended` 为 `true`，输出 `'before\ntail'`，错误含 `exited (code 3)`；下一段 `2` → 输出 `'2\n'`，`variablesLost` 为 `true` |
| `a descendant that keeps the output open does not hold up a crashed session` | 代码启动 `subprocess.Popen(["sleep", "30"])` 后 `os._exit(4)` → 3 秒内返回，`ended` 为 `true`，错误含 `exited (code 4)` |
| `cells from concurrent callers run one at a time, in order` | 同时提交 `time.sleep(0.3)` 后 `order = ["a"]`，和 `order.append("b")\nprint(order)` → 第二段输出 `"['a', 'b']\n"` |
| `a queued cell whose signal is already aborted does not run` | 第一段 `time.sleep(0.3)` 后 `ran = []`；排在后面、`signal` 已中止的 `ran.append(1)` → `ok` 为 `false`，`interrupted` 为 `aborted`；之后 `ran` → `'[]\n'` |
| `dispose stops the running cell and ends the process` | 取得进程号后执行 `time.sleep(30)`，200 ms 后 `dispose()` → 那一段 `interrupted` 为 `aborted`；`process.kill(pid, 0)` 抛错 |

- [ ] **Step 3: 运行，确认失败**

Run: 构建（无 `cp`），然后 `node --test tests/kernel.test.mjs`
Expected: FAIL，`does not provide an export named 'CodeKernel'`。

- [ ] **Step 4: 实现 `kernel.py`**

一个文件，只用标准库。

启动，按这个顺序：

1. `RX = os.fdopen(3, 'r', encoding='utf-8', newline='\n')`，`TX = os.fdopen(4, 'w', encoding='utf-8', newline='\n')`。把 fd 3、fd 4 设为不可继承，代码启动的子进程拿不到这两根管道。
2. `sys.path` 的第一项从脚本所在目录换成空字符串（当前目录）。
3. 新建一个模块对象，登记为 `sys.modules['__main__']`，`NAMESPACE` 是它的 `__dict__`。
4. `SIGINT` 交给 `_on_sigint`（见下）。
5. 自己建一根真正的管道接住输出：`r, w = os.pipe()`；启动转发进程 `subprocess.Popen(['cat'], stdin=r, stdout=1, close_fds=True)`，由它把管道里的内容转给宿主；然后 `os.dup2(w, 1)`、`os.dup2(w, 2)`，关掉 `r` 和 `w`。`sys.stdout`、`sys.stderr` 都 `reconfigure(encoding='utf-8', errors='backslashreplace')`，并记下这两个对象。
   - 宿主给的 fd 1 是 Node 的 `'pipe'`，实际是 socket。子进程 `echo two > /dev/stdout` 要重新打开 fd 1，打开 socket 会失败（`No such device or address`，本机复现过）。所以代码和子进程写的必须是真正的管道。
   - 转发放在单独的进程里：内核崩溃时，已经写进管道、还没转走的内容由它接着转完；管道的写端全部关闭后它自己退出。
6. 发 `ready`。
7. 进入主循环：逐行读 `RX`，`exec` 就执行一段代码，不认识的消息忽略，`RX` 结束时进程退出。

停止和发消息。停止只能落在代码执行期间，不能打断内核自己发了一半的消息：

```python
STATE = {'running': False, 'sending': False, 'pending': False, 'stopped': False}

def _on_sigint(signum, frame):
    STATE['stopped'] = True
    if not STATE['running']:
        return
    if STATE['sending']:
        STATE['pending'] = True
        return
    raise KeyboardInterrupt

def _send(message):
    line = json.dumps(message, allow_nan=False) + '\n'
    main = threading.current_thread() is threading.main_thread()
    with SEND_LOCK:
        if main:
            STATE['sending'] = True
        try:
            TX.write(line)
            TX.flush()
        finally:
            if main:
                STATE['sending'] = False
    if main and STATE['pending']:
        STATE['pending'] = False
        raise KeyboardInterrupt
```

执行一段代码，按这个顺序：

1. `STATE['stopped'] = False`；重新把 `SIGINT` 交给 `_on_sigint`（上一段代码可能换掉过）；`sys.stdout`、`sys.stderr` 换回启动时记下的对象。
2. `STATE['running'] = True`，发 `started`。宿主收到 `started` 才会发 `SIGINT`，所以这之后到来的 `SIGINT` 都属于这一段。
3. 刷新 `sys.stdout`、`sys.stderr`，用 `os.write(1, …)` 写开始标记。
4. `ast.parse`；最后一句是表达式就单独取出；`exec` 其余部分；再 `eval` 最后一句，值不是 `None` 时 `print(repr(value))`。文件名用 `<cell N>`，N 从 1 递增（语法错误的那一段也占一个号）。源码登记进 `linecache`。`sys.exit()` 只结束这一段，不结束进程。
5. 拿到再放开调用工具用的锁（任务 4 加这把锁）：代码的线程发起的调用还没结束时，这段代码不算结束。
6. `STATE['running'] = False`。
7. 刷新 `sys.stdout`、`sys.stderr` 和 C 库的输出缓冲（`ctypes.CDLL(None).fflush(None)`；取不到 C 库时跳过），写结束标记。扩展库经 C 的标准输出写的内容因此排在结束标记之前。
8. 发 `done`。

第 2 到第 6 步之间抛出的任何 `BaseException`，包括落在内核自己那几行上的 `KeyboardInterrupt`，都记成这一段的错误，只记第一个。`done` 一定发出。

错误文字（`done.error`）：

- 语法错误：`traceback.format_exception_only` 的输出，去掉末尾换行。
- 其它（包括 `KeyboardInterrupt` 等 `BaseException`）：

  ```text
  Traceback (cell <当前 N>):
    line <行号>: <去掉首尾空白的源码行>
  <异常类名>: <str(异常)>
  ```

  只列文件名是 `<cell …>` 的帧，最多最后 6 帧。帧不在当前这段代码里时写成 `  cell <K> line <行号>: …`。`str(异常)` 为空时最后一行只有类名。

- [ ] **Step 5: 实现 `kernel.ts`**

启动进程：

- `spawn(python, ['-u', script], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] })`。`script` 是与编译后的 `kernel.js` 同目录的 `kernel.py`，用 `fileURLToPath(new URL('./kernel.py', import.meta.url))` 转成文件路径，不能把 URL 直接放进参数。`-u` 让 Python 自己的输出不经缓冲直接写进管道，进程突然退出时没换行的半行也不会丢。启动前 `mkdir(cwd, { recursive: true })`。
- 子进程和 `stdio[1]` 到 `stdio[4]` 都要挂 `'error'` 监听，否则内核死掉时正在读写的管道会让整个 DSH 进程崩溃。管道的错误忽略，后果交给进程退出的处理。进程退出以后不再往 `stdio[3]` 写。
- `stdio[4]` 按 `\n` 切行，一行可能有几十兆。
- `stdio[2]` 只保留最后 2000 个字符，用于下面的启动失败说明。
- 等 `ready`，最多 15 秒。进程先退出、`spawn` 出错或超时：结束进程，`run()` 以 `ForgeError('FORGE_CODE_KERNEL', 'the Python session did not start: <stderr 的最后 2000 个字符，没有就用错误信息>')` 拒绝。解释器路径解析失败时，`run()` 以那个错误拒绝。一次 `run()` 被拒绝不影响排在后面的。
- 每个进程生成一个标记（`randomBytes(16).toString('hex')`），随每条 `exec` 发给内核。

收集输出：

- `stdio[1]` 一直在读。当前这段代码的开始标记之后、结束标记之前的字节归它，其余丢掉。标记可能被拆在两个数据块里。
- 按字节收集，最后整体按 UTF-8 解码。
- 收到 `done` 以后最多再等 2 秒结束标记，没等到就用已经收到的。
- 进程退出时，先开始清理（任务 4 中止还在等的请求，任务 8 取消后台调用），同时等 `stdio[1]` 和 `stdio[4]` 读到结尾，最多 2 秒：转发进程可能还在转崩溃前的输出，消息管道里也可能还有没读完的行。后代进程一直占着输出时，2 秒后不再等，销毁这几根流。输出用到此为止收到的。

`run()` 用一条 promise 链排队。轮到时：

1. 已经 `dispose()`，或 `options.signal?.aborted`：不执行，返回 `{ ok: false, output: '', error: 'not run: the call was stopped before the code started', images: [], interrupted: 'aborted', variablesLost: false, ended: false, elapsedMs: 0 }`。
2. `options.reset`：结束当前进程（关掉 `stdio[3]`，等 2 秒，还没退出就 `SIGKILL`）。这次重启不算丢变量。
3. 没有进程就启动。上一个进程是自己退出的或被杀掉的（不是 `reset`、不是 `dispose`）：这次的 `variablesLost` 为真，只报这一次。
4. 启动期间信号中止了：同第 1 条，不执行。
5. `code.trim() === ''`：不发给内核，直接返回成功的空结果。
6. 发 `exec`，开始计时，处理消息，直到收到 `done` 和结束标记。

时限和停止：

- `timeoutMs` 从发出 `exec` 起算，不含排队和启动的时间。超过 2147483647（定时器的上限）时按 2147483647 算。
- `options.signal` 中止（原因 `'aborted'`）、`timeoutMs` 到时（`'timeout'`）、`dispose()`（`'aborted'`）走同一条路：记下原因，给进程发 `SIGINT`，开始计 `graceMs`（缺省 5000）。还没收到这一段的 `started` 时，等收到再发 `SIGINT`、再开始计时。到时还没收到 `done`：`SIGKILL`，结果为 `ok: false`、`ended: true`、`interrupted: <原因>`、`error: 'the Python session did not stop and was ended; its variables are gone'`。任务 4 补上正在等工具答复时的做法。

结果：

- 收到 `done`：`ok` 为 `done.error === null`；`error` 只在不为 `null` 时带上；请求过停止就带上 `interrupted`，不管代码有没有接住 `KeyboardInterrupt`。
- 进程在执行中退出：`ok: false`、`ended: true`，`output` 是退出前收到的，`error` 是 `the Python session exited (code <N>); its variables are gone`，被信号杀掉时括号里写 `signal <名字>`；请求过停止就带上 `interrupted`。

`dispose()`：停止正在执行的那一段并等它返回，排队中的按上面第 1 条返回，然后结束进程并等它退出。可以重复调用。

- [ ] **Step 6: 把 `kernel.py` 带进 `lib/` 和发布包**

`packages/core/package.json`：

```json
"files": ["lib/**/*.js", "lib/**/*.d.ts", "lib/**/*.py"],
"scripts": { "build": "tsc -p . && cp src/kernel.py lib/kernel.py" }
```

`scripts/verify-release.mjs`，在检查 `client.js` 的那一段后面加：

```js
check(core.files?.includes('lib/**/*.py'), 'core: files must include lib/**/*.py')
check(await exists(join(root, 'packages/core/lib/kernel.py')), 'core: lib/kernel.py is missing (run build)')
```

在 `dist` 的循环里、检查 `lib/client.js` 的那一句旁边加：

```js
if (name === core.name) check(await exists(join(dist, name, 'lib/kernel.py')), 'dist: core lib/kernel.py missing')
```

`packages/core/src/index.ts` 导出 `CodeKernel` 和上面列出的类型。

- [ ] **Step 7: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail)"`
Expected: `# pass 167`、`# fail 0`。

Run: `node scripts/prepare-publish.mjs >/dev/null && node scripts/verify-release.mjs`
Expected: `release verification passed`。

- [ ] **Step 8: 提交**

```bash
git add packages/core/src/kernel.py packages/core/src/kernel.ts packages/core/src/index.ts packages/core/package.json scripts/verify-release.mjs tests/support/kernel.mjs tests/kernel.test.mjs
git commit -m "feat(core): persistent Python session with queued, interruptible runs"
```

---

### Task 4: 从会话里调用工具

**Files:**
- Modify: `packages/core/src/kernel.py`、`packages/core/src/kernel.ts`
- Test: `tests/kernel-forge.test.mjs`

**Interfaces:**
- Consumes: 任务 3 的消息格式、`_send`、`NAMESPACE`、`STATE`、`KernelDispatch`、`KernelReply`、`KernelCallError`、`startKernel`。
- Produces（会话里的名字）：`forge`、`ToolError`、`OutcomeUnknown`、`ToolStopped`、`help`。内核一侧供任务 5、8 使用：`_rpc(method: str, params: dict) -> Any`，发一条 `call` 并等到对应的 `reply`，失败时按 `KernelCallError.kind` 抛异常；skill 句柄类和它把参数编码成 `arguments` 的那个函数。
- 内核发给宿主的三种请求，任务 7 要照这个实现：

| `method` | `params` | 成功时的 `value` |
|---|---|---|
| `skills` | `{}` | skill 名字的列表 |
| `tools` | `{ "skill": name }` | 列表，每项 `{ "tool_id", "semantics", "description", "input_schema" }`，后两项可以没有 |
| `tool` | `{ "skill", "tool", "arguments", "semantics" }` | 工具的 `outputs` |

- [ ] **Step 1: 写失败的测试** `tests/kernel-forge.test.mjs`

测试数据（照抄，下面的期望值依赖它）：

```js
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
```

帮手：
- `host(replies = {})`：`skills` 答 `['dual-arm']`，`tools` 答 `SPECS`，`tool` 按 `replies[params.tool]` 答，缺省 `{ ok: true, value: { done: true } }`；`toolCalls()` 返回收到的 `tool` 请求的 `params`。
- `failed(kind, code, message, more)`：`{ ok: false, error: { kind, code, message, skill: 'dual-arm', tool: 'manipulation.pick', ...more } }`。
- `untilStopped(reply)`：`tool` 请求等到 `signal` 中止才答 `reply`；其它请求答 `SPECS`。

| 测试名 | 断言 |
|---|---|
| `forge.skills() lists the running skills` | 输出 `"['dual-arm']\n"` |
| `a tool id is an attribute path and keyword arguments are its arguments` | `arm.motion.move_pose(arm="left", xyz=[0.3, 0.1, 0.2])` 输出 `"{'done': True}\n"`；`toolCalls()` 为 `[{ skill: 'dual-arm', tool: 'motion.move_pose', semantics: 'action', arguments: { arm: 'left', xyz: [0.3, 0.1, 0.2] } }]` |
| `call() takes any tool id, and a dict for keys that are not Python names` | `arm.call("weird-id", {"from": 1}, to=2)` 的 `arguments` 为 `{ from: 1, to: 2 }` |
| `a tool the skill does not have is refused without asking the gateway` | `arm.motion.fly()` 的错误含 `ToolError: FORGE_CODE_UNKNOWN_TOOL: dual-arm has no tool 'motion.fly'`；没有 `tool` 请求 |
| `array-like arguments become lists; NaN and other values JSON cannot carry are errors of the cell` | 有 `tolist()`（返回 `[1.5, 2.5]`）的对象作 `xyz` → `arguments` 为 `{ arm: 'left', xyz: [1.5, 2.5] }`；`arm=object()` → `TypeError`；`xyz=[float("nan")]` → `ValueError`；这两次不发请求；之后 `1 + 1` → `'2\n'` |
| `print(handle) lists the tools, help(tool) explains one; types read anyOf, $ref and defaults` | `print(arm)` 输出下面的清单 A；`help(arm.motion.move_pose)` 输出清单 B |
| `a group of tools prints and helps like a handle; names starting with _ are not tools` | `print(arm.motion)` 和 `help(arm.motion)` 都输出清单 C；`[hasattr(arm, "_repr_html_"), hasattr(arm.motion, "_x")]` → `'[False, False]\n'` |
| `a failed tool raises ToolError and, uncaught, the rest of the code does not run` | `pick` 答 `failed('failed', 'GRASP_SLIPPED_OR_EMPTY', 'gripper closed on nothing', { retryable: true, details: { width: 0 }, invocationId: 'inv-3' })`；`arm.manipulation.pick()\narm.camera.look()` 的错误为 `'Traceback (cell 1):\n  line 2: arm.manipulation.pick()\nToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (dual-arm manipulation.pick)'`，只发出了 `pick`；接住后打印 `e.code, e.retryable, e.details, e.skill, e.tool, e.invocation_id` → `"GRASP_SLIPPED_OR_EMPTY True {'width': 0} dual-arm manipulation.pick inv-3\n"` |
| `OutcomeUnknown is a ToolError that "except Exception" catches` | `pick` 答 `failed('unknown', 'OUTCOME_UNKNOWN', 'the action did not finish', { retryable: true, invocationId: 'inv-9' })`；`except Exception as e` 打印类名、`isinstance(e, ToolError)`、`e.invocation_id` → `'OutcomeUnknown True inv-9\n'`；`e.retryable` → `False` |
| `ToolStopped is a ToolError that "except Exception" catches` | 同上，`kind` 为 `stopped`、没有 `code` → `'ToolStopped True inv-9\n'` |
| `threads of the code call tools one at a time` | 每个 `tool` 请求耗时 50 ms；3 个线程各调一次 `arm.camera.look` → 同时进行的请求最多 1 个 |
| `the code is not over while a call started by one of its threads is running` | `tool` 请求耗时 300 ms；代码在子线程里调用后只 `sleep(0.1)` → `run()` 返回时请求已经结束 |
| `a stop reaches the pending call, the code gets KeyboardInterrupt, and calls made afterwards still go out` | `pick` 用 `untilStopped(failed('stopped', undefined, 'the action was stopped'))`，`camera.look` 立刻成功；`try: pick()`、`finally: camera.look()`，`timeoutMs: 200` → `interrupted` 为 `timeout`，错误以 `KeyboardInterrupt` 结尾；收到的请求依次是 `['manipulation.pick', false]`、`['camera.look', false]`（第二项是请求进来时 `signal.aborted`） |
| `a call that reaches the host after a stop without the stop mark is not sent` | 代码先把 `SIGINT` 设为 `SIG_IGN`，`sleep(0.4)` 后在第 5 行调用 `arm.camera.look()`，`timeoutMs: 200` → 错误匹配 `/line 5: arm\.camera\.look\(\)\nKeyboardInterrupt$/`；没有 `tool` 请求；`ended` 为 `false` |
| `a stop while a thread of the code waits for a tool also interrupts the main thread` | 子线程调用 `untilStopped` 的 `pick`，主线程 `time.sleep(30)`，`timeoutMs: 300` → `interrupted` 为 `timeout`，错误以 `KeyboardInterrupt` 结尾，`ended` 为 `false`，`elapsedMs` < 3000 |
| `a call that completes while the code is being stopped still ends the code with KeyboardInterrupt` | `untilStopped({ ok: true, value: { held: true } })`；`r = arm.manipulation.pick()\nprint("after", r)`，`timeoutMs: 200` → 输出 `''`，错误匹配 `/line 2: r = arm\.manipulation\.pick\(\)\nKeyboardInterrupt$/` |
| `a session that dies during a call has the call cancelled before the run returns` | `tool` 请求在 `signal` 中止 100 ms 后才答；代码 0.2 秒后 `os._exit(7)` → `ended` 为 `true`，错误含 `exited (code 7)`，`run()` 返回时那个请求已经答完 |
| `a session that dies while a large reply is being written to it does not take the host down` | `tool` 答一个 64 MiB 的字符串；代码 0.05 秒后 `os._exit(9)`，调用工具后 `sleep(5)` → 测试进程不崩溃，`ended` 为 `true`，错误含 `exited (code 9)`；下一段 `1` → `'1\n'` |
| `code that keeps calling tools after a stop is still ended after the grace period` | `graceMs: 300`；`try: pick()`、`finally: while True: camera.look()`（每次 20 ms），`timeoutMs: 200` → `ended` 为 `true`，错误含 `did not stop` |

清单 A（`print(arm)`）：

```text
dual-arm (5 tools)
  camera.look()  query  Take a picture.
  manipulation.pick(...)  action
  motion.home()  action  Go home.
  motion.move_pose(arm: 'left'|'right', xyz?: list[float], speed: float = 0.1, frame?: 'base'|'tool')  action  Move one arm.
  weird-id(...)  query
```

清单 B（`help(arm.motion.move_pose)`）：

```text
motion.move_pose(arm: 'left'|'right', xyz?: list[float], speed: float = 0.1, frame?: 'base'|'tool')  action
Move one arm. Long text that is not shown.
  arm (required): 'left'|'right'
  xyz: list[float]
  speed: float = 0.1  m/s
  frame: 'base'|'tool'
```

清单 C（`print(arm.motion)`）：

```text
dual-arm motion (2 tools)
  motion.home()  action  Go home.
  motion.move_pose(arm: 'left'|'right', xyz?: list[float], speed: float = 0.1, frame?: 'base'|'tool')  action  Move one arm.
```

三份清单打印时末尾都有一个换行。

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/kernel-forge.test.mjs`
Expected: FAIL，`NameError: name 'forge' is not defined`。

- [ ] **Step 3: 实现宿主一侧（`kernel.ts`）**

执行期间收到 `call`：

- 这一段已经请求过停止，而消息里没有 `after_stop: true`：不交给 `dispatch`，立刻答复 `{ ok: false, error: { kind: 'interrupted', message: 'the code was stopped' } }`。这是内核看到停止之前发出、已经不再等的调用。
- 否则每个 `call` 一个 `AbortController`，它的 `signal` 交给 `dispatch(method, params, signal)`，把结果答复内核。`dispatch` 抛出时答复 `{ kind: 'failed', code: 'FORGE_INTERNAL', message }`。答复里的错误没有 `skill`、`tool` 时，从这次请求的 `params` 里补上（是字符串才补）。
- 带 `after_stop` 的调用照常处理，用新的 `AbortController`，不拦（用户定）。

请求停止时（补充任务 3 的规则）：

- 有 `call` 正在等答复：不发 `SIGINT`。中止它们的 `AbortController`，等这些 `dispatch` 都返回；不管返回什么，都答复内核 `{ ok: false, error: { kind: 'interrupted', message: 'the code was stopped' } }`。这个调用的实际结果由任务 7 的调用记录负责。答复发出后开始计 `graceMs`。
- 没有 `call` 在等：照任务 3，发 `SIGINT`，开始计 `graceMs`。
- `graceMs` 一旦开始，就不因为之后的 `call` 暂停。到时还没收到 `done` 就杀掉进程。

进程退出或被杀时：中止所有还在等答复的 `call` 的 `AbortController`，等它们的 `dispatch` 都返回，再给出这次 `run()` 的结果（`ended: true`）。不往已经退出的进程写答复。

- [ ] **Step 4: 实现内核一侧（`kernel.py`）**

- 三个异常类，都是普通异常：
  - `ToolError(Exception)`，属性 `code`、`message`、`retryable`、`details`、`skill`、`tool`、`invocation_id`；
  - `OutcomeUnknown(ToolError)`，`retryable` 固定为 `False`；
  - `ToolStopped(ToolError)`。
  三者的 `str()` 都是 `"<code>: <message>"`，可重试时加 `" [retryable]"`，知道来源时加 `" (<skill> <tool>)"`；没有 `code` 时省掉 `"<code>: "`。
- `_rpc(method, params)`：在一把 `threading.Lock`（任务 3 第 5 步说的那把锁）里发 `call`，读 `RX` 直到 `id` 相同的 `reply`，其它行丢弃。`STATE['stopped']` 为真时消息加 `"after_stop": true`。`ok` 为真返回 `value`；否则按 `error.kind` 抛：`failed` 抛 `ToolError`，`unknown` 抛 `OutcomeUnknown`，`stopped` 抛 `ToolStopped`，`invocationId` 放进 `invocation_id`。`interrupted`：`STATE['stopped'] = True`；当前线程不是主线程时先 `signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)`，让主线程也停下。不用 `_thread.interrupt_main()`：它只设一个标记，主线程在 `sleep`、`join` 这类阻塞调用里要等调用返回才看得到；真的信号会把阻塞调用打断。然后抛 `KeyboardInterrupt()`。没有代码在执行时调用它，抛 `RuntimeError('tools can only be called while code is running')`。
- `forge.skills() -> list[str]`：`_rpc('skills', {})`。
- `forge.skill(name)`：`_rpc('tools', {'skill': name})`，返回一个句柄，里面存着这次取到的清单。每次调用都重新取。
- 句柄：
  - `.call(tool_id, *args, **kwargs)`：`args` 最多一个，且必须是字典，与 `kwargs` 合并成 `arguments`。`tool_id` 不在清单里时抛 `ToolError(code='FORGE_CODE_UNKNOWN_TOOL', message="<skill> has no tool '<tool_id>'")`，不发请求。否则 `_rpc('tool', {'skill', 'tool', 'arguments', 'semantics'})`，`semantics` 取自清单。
  - 其它属性得到一个“路径”对象；路径对象再取属性就在后面接上 `.<名字>`；调用路径对象等于 `.call(<路径>, …)`。下划线开头的名字在句柄和路径对象上都抛 `AttributeError`，不当成工具。工具 id 的第一段是 `call` 时（任务 8 起还有 `start`），用 `arm.call("<tool_id>", …)` 调用。
  - `repr(句柄)` 是上面测试里的那张清单，按 `tool_id` 排序，不带结尾的换行。第一行是 `<skill> (N tools)`，只有一个时写 `1 tool`。
  - `repr(路径对象)`：路径正好是一个工具时，是 `help` 输出的第一行；否则是 id 以 `<路径>.` 开头的那些工具的清单，第一行是 `<skill> <路径> (N tools)`。
- 参数编码：字典、列表、元组逐层处理；有 `tolist()` 方法的对象（numpy 的数组和数值）先调用它；其余交给 `json.dumps(..., allow_nan=False)`，它抛的 `TypeError`、`ValueError` 原样留给代码，请求不发出。
- 签名的写法：
  - 清单项没有 `input_schema`，或它的 `properties` 不是字典：`tool_id(...)`。
  - 否则 `tool_id(<参数>)`：必填的在前，其余在后，各自按 `properties` 里的顺序。必填的写成 `名字: 类型`；选填、有 `default` 的写成 `名字: 类型 = <repr(默认值)>`；选填、没有默认值的写成 `名字?: 类型`。
  - 类型：
    - `$ref` 是 `#/$defs/<名字>` 或 `#/definitions/<名字>` 时，按这个工具 `input_schema` 里对应的那一项来写；找不到就写 `<名字>`。
    - 有 `enum` 时，把各个值用 `repr` 写出，以 `|` 连接。
    - `anyOf`、`oneOf`：逐项写出，去掉 `null`，以 `|` 连接。`type` 是列表时同样处理。
    - `string` 写 `str`，`number` 写 `float`，`integer` 写 `int`，`boolean` 写 `bool`，`object` 写 `dict`；`array` 写 `list[<元素类型>]`，元素类型不明时写 `list`；其余写 `any`。
  - 清单里的一行：两个空格、签名、两个空格、`semantics`；有说明时再加两个空格和说明的第一句（到第一个 `". "` 或换行为止，保留句号）。
- `help(x)`：`x` 是对应一个工具的路径对象时，打印签名加 `semantics` 一行、完整的说明、每个参数一行（`  名字 (required): 类型`，选填的不带 `(required)`，有默认值时类型后面加 ` = <repr(默认值)>`，有说明时再加两个空格和说明）。`x` 是句柄或其它路径对象时等于 `print(x)`。其它对象打印 `pydoc.render_doc(x, renderer=pydoc.plaintext)`。

- [ ] **Step 5: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail)"`
Expected: `# pass 186`、`# fail 0`。

- [ ] **Step 6: 提交**

```bash
git add packages/core/src/kernel.py packages/core/src/kernel.ts tests/kernel-forge.test.mjs
git commit -m "feat(core): call gateway tools from the Python session through forge.skill()"
```

---

### Task 5: 会话里的图片

**Files:**
- Modify: `packages/core/src/kernel.py`、`packages/core/src/kernel.ts`（收集 `image` 消息）
- Test: `tests/kernel-images.test.mjs`

**Interfaces:**
- Consumes: 任务 3 的 `image` 消息格式和 `KernelRunResult.images`；任务 4 的句柄、异常和 `_rpc`。
- Produces（会话里的名字）：`Image`、`show`。内核一侧供任务 8 使用：把工具结果里的图片换成 `Image` 的函数，参数是值和名字前缀 `"<skill> <tool>"`。

- [ ] **Step 1: 写失败的测试** `tests/kernel-images.test.mjs`

帮手：`PNG` 为 8 字节的 PNG 文件头，`JPEG` 为 `ff d8 ff e0 01 02 03 04`；`wire(bytes, contentType)` 生成约定形状的图片对象；`withCamera(t, outputs, replies)`：`camera.look`、`motion.move_pose`、`manipulation.pick`（都标 query）答 `outputs`，`replies` 按工具 id 覆盖，`sent` 收集每次的 `arguments`；`IMAGING` 为 `python3 -c "import numpy, PIL"` 是否成功；`pixels(data)` 用 `python3` 和 Pillow 读出像素列表的文字。

| 测试名 | 断言 |
|---|---|
| `an image a tool returns is an Image object and is not shown by itself` | `outputs` 为 `{ view: <PNG>, n: 1 }`；`print(r)` → `"{'view': Image(image/png, 8 bytes, not shown), 'n': 1}"`；类名、`content_type`、`len(data)` → `Image image/png 8`；`images` 为空 |
| `show(image) hands it over, named after the tool and the field` | `show(r["view"])` → `images` 为 `[['dual-arm camera.look view', 'image/png', PNG]]`；之后打印它 → `Image(image/png, 8 bytes, shown)` |
| `show(result) hands over every image in it, in order; a caption names them` | `outputs` 为 `{ top: <JPEG>, arms: [{ wrist: <PNG> }] }`；`show(r)` 再 `show(r, caption="after pick")` → 名字依次 `dual-arm camera.look top`、`dual-arm camera.look arms[0].wrist`、`after pick`、`after pick` |
| `other fields of an image object stay with it as meta` | `top` 是 JPEG 图片对象，另有 `camera: 'head'`、`depth: <PNG>`；打印 `meta["camera"]`、`meta["depth"]` → `head Image(image/png, 8 bytes, not shown)`；`show(r)` → `top`、`top.depth` 两张；`r["top"]` 传给 `motion.move_pose(view=…)` → 发出的参数与原对象完全相同 |
| `show() takes an image file and image bytes` | 写出 `shot.png` 后 `show("shot.png")`，再 `show(<JPEG 字节>, caption="raw")` → `[['shot.png', 'image/png', PNG], ['raw', 'image/jpeg', JPEG]]` |
| `show() takes a figure or a PIL-style image by asking it for PNG bytes` | 有 `savefig(target, format)` 的对象 → 名字 `image`；有 `save(target, format)` 和 `size` 的对象加 `caption="crop"` → 名字 `crop`；两张都是 `image/png` 的 `PNG` |
| `show() refuses what is not an image and says what an array needs` | `show(b"not an image")` → `ValueError`；`show(123)` → `TypeError`；`show(Image("image/bmp", b"BM"))` → `ValueError`；`sys.modules["PIL"] = None` 后 `show` 一个有 `__array_interface__` 的对象 → `TypeError`，信息里提到 Pillow |
| `show() turns float and bool arrays into 8-bit images`（`IMAGING` 为假时 skip，理由写 `needs numpy and Pillow in python3`） | `[[0.0, 1.0], [3.0, nan]]` → `[0, 85, 255, 0]`；`[[0.0, 0.2], [1.0, inf]]` → `[0, 51, 255, 0]`；`[[True, False], [False, True]]` → `[255, 0, 0, 255]` |
| `a final expression that is an image echoes text only` | `arm.camera.look()["view"]` → 输出 `'Image(image/png, 8 bytes, not shown)\n'`，`images` 为空 |
| `an Image passed to a tool goes out in the agreed JSON shape, whether a tool or the code made it` | 嵌在 `ref={"frames": [r["view"]]}` 里 → 发出 `{ arm: 'left', ref: { frames: [wire(PNG, 'image/png')] } }`；`mask=Image("image/png", png)` → `{ mask: wire(PNG, 'image/png') }` |
| `images in the details of a failure are Image objects too` | `pick` 失败，`details: { snapshot: <JPEG> }`；接住后 `show(e.details["snapshot"])` → `[['dual-arm manipulation.pick error.snapshot', 'image/jpeg', JPEG]]` |
| `images shown before an error still come back` | `show(arm.camera.look())\n1 / 0` → `ok` 为 `false`，`images` 有 1 张 |

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/kernel-images.test.mjs`
Expected: FAIL，第一个测试里打印的是原始的字典（含 base64），不是 `Image(…)`。

- [ ] **Step 3: 实现**

`kernel.ts`：执行期间收到 `image` 消息，就往这次结果的 `images` 里加一项 `{ name, contentType: content_type, data: Buffer.from(data, 'base64') }`。代码出错、被停止或进程退出时，已经收到的照样返回。

`kernel.py`：

- `Image(content_type, data, name='image', meta=None)`，代码也可以自己构造。属性 `content_type`、`data`（`bytes`）、`name`、`meta`（字典，缺省为空）、`shown`（初始为假）。`repr` 是 `Image(<content_type>, <len(data)> bytes, shown)` 或 `…, not shown)`。
- 约定的形状：字典里 `type == 'image'`，`content_type` 和 `data` 都是字符串。
- 收：`tool` 请求成功时逐层走一遍 `value`，把符合约定的字典换成 `Image`。字典里另外的字段放进 `meta`，同样逐层处理。`name` 是 `"<skill> <tool> <字段路径>"`，字段路径用 `.` 连接键，列表下标写成 `[i]`。`ToolError.details` 同样处理，字段路径前加 `error.`。
- 发：参数编码时把 `Image` 换回约定的字典，`meta` 里的字段一并带上。
- `show(x, caption=None)`，按下面的顺序判断 `x`：

  | `x` | 做什么 |
  |---|---|
  | `Image` | 交出它，标记 `shown`；然后交出它的 `meta` 里的 `Image`。`content_type` 不是下面四种之一时抛 `ValueError` |
  | 字典、列表、元组 | 逐层找出里面的 `Image`，按顺序全部交出 |
  | `str` 或 `os.PathLike` | 读文件，按文件头判断类型，名字用文件名（不含目录） |
  | `bytes`、`bytearray`、`memoryview` | 按文件头判断类型，名字用 `image` |
  | 有 `savefig` 方法（matplotlib 的图） | `savefig(缓冲区, format='png')`，名字用 `image` |
  | 有 `save` 方法和 `size` 属性（PIL 图像） | `save(缓冲区, format='PNG')`，名字用 `image` |
  | 有 `__array_interface__`（numpy 数组） | 导入 `numpy` 和 `PIL.Image`，导入不了就抛 `TypeError('show() needs numpy and Pillow to encode an array: install numpy pillow')`。布尔数组和浮点数组先按下面的办法转成 8 位整数，然后 `PIL.Image.fromarray`，再按上一行处理 |
  | 其它 | 抛 `TypeError('show() takes an Image, a tool result, an image file, image bytes, an array, a PIL image or a matplotlib figure')` |

  给了 `caption` 时，这次交出的每张图都用它做名字。
- 转成 8 位整数：布尔值真为 255、假为 0。浮点数组只看有限的值（`numpy.isfinite`）：没有有限值时全部为 0；有限值都在 0 到 1 之间时乘 255；否则按有限值的最小值和最大值线性缩放到 0 到 255，最大值等于最小值时全部为 0。NaN 和无穷记为 0。最后四舍五入（`numpy.rint`）、限制在 0 到 255、转成 `uint8`。深度图和点云渲染出来的都是浮点数组，Pillow 不能直接编码它们。
- 文件头：PNG 是 `\x89PNG\r\n\x1a\n`，类型 `image/png`；JPEG 是 `\xff\xd8\xff`，`image/jpeg`；GIF 是 `GIF87a` 或 `GIF89a`，`image/gif`；WebP 是开头 `RIFF` 且第 9 到 12 字节是 `WEBP`，`image/webp`。都不是就抛 `ValueError('not a PNG, JPEG, WebP or GIF image')`。
- 交出一张图：`_send({'op': 'image', 'name', 'content_type', 'data': <base64>})`。

- [ ] **Step 4: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 197`、`# fail 0`、`# skipped 1`（`python3` 装了 numpy 和 Pillow 的机器上是 198 和 0）。

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/kernel.py packages/core/src/kernel.ts tests/kernel-images.test.mjs
git commit -m "feat(core): Image objects and show() in the Python session"
```

---

### Task 6: 内核的虚拟环境

**Files:**
- Modify: `packages/core/src/bootstrap.ts`、`packages/core/src/index.ts`
- Test: `tests/code-venv.test.mjs`

**Interfaces:**
- Consumes: `bootstrap.ts` 里已有的 `detectInstaller`、`defaultExec`、`firstLine`、`BootstrapExec`。
- Produces:

```ts
export interface CodeVenvOptions {
  readonly home: string
  readonly env?: NodeJS.ProcessEnv
  readonly exec?: BootstrapExec
}
/** Create `<home>/support/code-venv` with pip in it when it is missing, and return its interpreter. Concurrent callers share one creation. */
export async function ensureCodeVenv(options: CodeVenvOptions): Promise<string>
```

- [ ] **Step 1: 写失败的测试** `tests/code-venv.test.mjs`

帮手 `runner({ uv = true, python = true, fail = false, uvFails = false, pythonVersion = 'Python 3.12.3' })`：记下每条命令（`[file, ...args]`）。`--version`：`uv` 按 `uv`、其它按 `python` 决定成功（输出 `uv 0.12.0` 或 `pythonVersion`）还是抛错。创建环境的命令先建 `<目录>/bin` 并写出 `bin/python`，等 50 ms；`fail` 时、或 `uvFails` 且命令是 `uv` 时，再抛带 `stderr: 'error: no network\n'` 的错误。`created(calls)` 取出含 `venv` 的那些命令。

| 测试名 | 断言 |
|---|---|
| `with uv the environment is Python 3.12 and has pip` | 返回 `<home>/support/code-venv/bin/python`；最后一条命令是 `['uv', 'venv', '--python', '3.12', '--seed', <目录>]` |
| `without uv the first Python that answers creates it` | 最后一条命令是 `['python3.12', '-m', 'venv', <目录>]` |
| `when uv cannot create it, the venv module of a Python does` | `created` 的命令依次由 `uv`、`python3.12` 执行；返回的解释器存在 |
| `an existing environment is used as it is` | 第二次调用不执行任何命令 |
| `a half-created environment without the ready mark is created again` | 事先只建好 `<目录>/bin/python`、没有 `.forge-ready` → 执行了创建环境的命令，返回解释器路径，之后目录里有 `.forge-ready` |
| `sessions that start at the same time create it once` | 同时两次调用返回同一路径；`created` 只有一条 |
| `a failed creation leaves nothing behind and says why` | 以 `FORGE_CODE_ENV_MISSING` 拒绝，信息含 `no network`；目录不存在 |
| `without uv and without Python there is nothing to create it with` | 以 `FORGE_CODE_ENV_MISSING` 拒绝 |
| `a caller that arrives while the environment is being created shares its outcome` | `uv: false`、`fail: true`；第一次调用开始 20 ms 后再调一次（此时 `bin/python` 已经写出）→ 两次都以 `FORGE_CODE_ENV_MISSING` 拒绝 |
| `a Python older than 3.10 is not used` | `uv: false`、`pythonVersion: 'Python 3.9.18'` → 以 `FORGE_CODE_ENV_MISSING` 拒绝，`created` 为空 |

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/code-venv.test.mjs`
Expected: FAIL，`does not provide an export named 'ensureCodeVenv'`。

- [ ] **Step 3: 实现 `ensureCodeVenv`，放在 `bootstrap.ts`**

- 把 `detectInstaller` 里逐个试 Python 的那一段拆成 `detectPython(explicitPython, env, exec)`，返回 `kind` 为 `python` 或 `none` 的 `InstallerTool`。加一个可选参数 `minimum`（如 `{ major: 3, minor: 10 }`），给了就跳过版本低于它的解释器。`detectInstaller` 改为先试 uv、再调用它（不传 `minimum`），行为不变。
- 目录是 `<home>/support/code-venv`，解释器是其中的 `bin/python`。
- 先看这个目录是不是正在创建：是的话等同一个 promise，结果与它相同，不再创建；结束后（成功或失败）从记录里删掉。登记要在第一个 `await` 之前完成。
- 不在创建中、目录里又有标记文件 `.forge-ready` 时，直接返回解释器路径，不执行任何命令。这两步的顺序不能反：创建过程中解释器文件先出现，pip 还没装好。
- 创建成功后才写 `.forge-ready`。目录存在却没有标记（例如创建到一半时宿主被强制结束，留下没装 pip 的环境），先删掉整个目录再创建。
- 否则依次尝试，第一个成功的就返回解释器路径（`env` 缺省 `process.env`，`exec` 缺省 `defaultExec`，命令超时 180000 ms，带上 `env`）：
  1. 有 uv：`uv venv --python 3.12 --seed <目录>`；
  2. `detectPython(undefined, env, exec, { major: 3, minor: 10 })` 找到的 Python：`<命令> -m venv <目录>`。内核要求 3.10 以上，不加这个限制会选中 3.9。
- 每次尝试失败都先删掉这个目录。
- 都没有成功：抛 `ForgeError('FORGE_CODE_ENV_MISSING', …)`。
  - 试过命令的，说明是 `could not create <目录>: <每次失败一段，写成 "<命令>: <stderr 的第一行，没有就用 message 的第一行>"，以 "; " 连接>`；
  - 一个命令都没试的，说明是 `no uv or Python interpreter found to create <目录>; install uv, or python3 with the venv module`。
- `index.ts` 导出 `ensureCodeVenv` 和 `CodeVenvOptions`。

- [ ] **Step 4: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 207`、`# fail 0`、`# skipped 1`。`tests/bootstrap.test.mjs` 必须仍然通过。

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/bootstrap.ts packages/core/src/index.ts tests/code-venv.test.mjs
git commit -m "feat(core): create the virtual environment of the Python session on first use"
```

---

### Task 7: `ForgeOperations.codeRun`

**Files:**
- Modify: `packages/core/src/operations.ts`、`packages/core/src/images.ts`、`packages/core/src/index.ts`
- Create: `tests/support/code.mjs`
- Test: `tests/code-run.test.mjs`

**Interfaces:**
- Consumes: 任务 1 的三个判定函数；任务 2 的 `toolCall` 选项 `spec`、`signal`，`invocationWait(…, { signal, pollIntervalMs })` 和 `startGateway`；任务 3 的 `CodeKernel`；任务 4 的三种请求和 `KernelCallError` 的四种 `kind`；任务 6 的 `ensureCodeVenv`。
- Produces:

```ts
// images.ts
/** Replace every image in a JSON value by a one-line summary such as `Image(image/png, 48213 bytes)`. */
export function summarizeImages(value: unknown): unknown

// operations.ts
/** One gateway tool call made from forge_code. Images in arguments and details are summarized. */
export interface CodeCallRecord {
  readonly skill: string
  readonly tool: string
  readonly arguments: unknown
  readonly elapsedMs: number
  /** `running`: started with start() and not finished when the code ended (task 8). */
  readonly status: 'succeeded' | 'failed' | 'stopped' | 'unknown' | 'running'
  readonly code?: string
  readonly message?: string
  readonly retryable?: boolean
  readonly details?: unknown
  readonly invocationId?: string
  /** A cancellation was requested: the code was stopped, or it cancelled the call. */
  readonly cancelRequested?: true
  /** Started by an earlier run; this is its final result (task 8). */
  readonly startedEarlier?: true
}
export interface CodeRunResult extends KernelRunResult {
  /** The tool calls of this run, in order. */
  readonly calls: readonly CodeCallRecord[]
}
/** Run Python in the persistent session of one conversation; its tool calls go to the gateways of running Forge 2 skills. */
async codeRun(session: string, code: string, options?: KernelRunOptions): Promise<CodeRunResult>
/** Interpreter of the sessions' virtual environment, created on first use. */
async codePython(): Promise<string>
/** End the session of one conversation, or every session when none is named. */
async codeDispose(session?: string): Promise<void>
```

- 测试用的帮手，任务 8 也用：

```js
// tests/support/code.mjs
/**
 * ForgeOperations over the fixture skill forge2-minimal, whose runtime is a fake gateway made from `tools`.
 * `runtimeFields` overrides fields of that runtime; `options` goes to the ForgeOperations constructor.
 * The sessions are ended before the gateway closes. Returns { operations, gateway, runtime, home };
 * the test may change `runtime` (for example its status).
 */
export async function setupCode(t, tools, runtimeFields = {}, options = {})
/** The event log, once it contains `text`: events are appended without being awaited. */
export async function eventLog(home, text)
```

`setupCode` 的做法：

1. 建临时目录作为 `home`，`new ForgeOperations({ home, ...options })`。
2. 先登记 `t.after`：`await operations.codeDispose()`，再删掉 `home`。`t.after` 按登记的先后执行，这样内核和后台调用先于假 Gateway 结束；反过来的话，取消请求连不上 Gateway，每个测试收尾都要白等 5 秒。
3. 把 `fixtures/skills/forge2-minimal` 复制到 `<home>/skills/`。
4. `startGateway(t, tools)`，`runtime` 为 `{ skill: 'forge2-minimal', status: 'healthy', forgeVersion: '2', gatewayUrl: <gateway.url>, startedAt: '2026-12-17T00:00:00.000Z', ...runtimeFields }`。
5. `operations.runtime.status = async name => (name === 'forge2-minimal' ? runtime : undefined)`；`operations.codePython = async () => 'python3'`。

`eventLog` 每 20 ms 读一次 `<home>/runtime/logs/events.jsonl`，读到含 `text` 的内容就返回全文，100 次还没有就抛错。

- [ ] **Step 1: 写测试帮手和失败的测试** `tests/support/code.mjs`（按上面的说明）、`tests/code-run.test.mjs`

`PNG` 同任务 5；`ok(outputs)` 为 `{ status: 'succeeded', outputs }`；`ARM` 为 `arm = forge.skill("forge2-minimal")\n`。

| 测试名 | Gateway 的工具 | 断言 |
|---|---|---|
| `the example of the design: a failed pick stops the code, every call is recorded, the shown image comes back` | `camera.look`（query，返回含一张 PNG 的 `image`）、`perception.locate`（query，`{ id: 'obj-1' }`）、`manipulation.pick`（action，失败：`GRASP_SLIPPED_OR_EMPTY`、`gripper closed on nothing`、可重试）、`manipulation.place`（action） | 跑设计第 6.1 节的例子（skill 名换成 `forge2-minimal`）：错误为 `'Traceback (cell 1):\n  line 5: r = arm.manipulation.pick(target=target["id"])\nToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (forge2-minimal manipulation.pick)'`；记录依次为 `camera.look` 成功、`perception.locate` 成功、`manipulation.pick` 失败（`skill` 为 `forge2-minimal`，`retryable: true`，`invocationId: 'inv-1'`，`arguments: { target: 'obj-1' }`）；`images` 为 `[['forge2-minimal camera.look image', 'image/png', PNG]]`；Gateway 没收到 `place`；事件日志里有 `"tool":"manipulation.pick"`，`code.run` 事件里没有 `乐事薯片` |
| `an action returns its outputs, and status fields inside them are left to the code` | `gripper.set`（action，成功，`{ reached_goal: false, error_code: 'EXECUTION_TIMED_OUT' }`） | 输出 `"{'reached_goal': False, 'error_code': 'EXECUTION_TIMED_OUT'}\n"`；记录为成功 |
| `a call the gateway refuses is a ToolError with the gateway own error, whatever the status code` | `base.move`（`http: 400`）、`base.turn`（`http: 503`，`error: { code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true }`） | 逐个调用并接住，打印类名、`code`、`retryable` → `'ToolError REFUSED False\nToolError FORGE_TOOL_GATEWAY_BUSY True\n'`；记录为 `[['failed', 'REFUSED'], ['failed', 'FORGE_TOOL_GATEWAY_BUSY']]` |
| `a failure the code catches is still in the call record` | `manipulation.pick`（action，失败 `TARGET_NOT_FOUND`） | 接住后 `ok` 为 `true`；记录为 `[['manipulation.pick', 'failed', 'TARGET_NOT_FOUND']]` |
| `a Forge 1 skill is not listed and its handle is refused` | 无；`runtimeFields` 为 `{ forgeVersion: '1' }` | `forge.skills()` → `'[]\n'`；`forge.skill("forge2-minimal")` 的错误含 `ToolError: FORGE_CODE_FORGE_VERSION: ` |
| `a skill restarted after forge.skill() makes the old handle ask for a new one` | `camera.look`（query） | 第一段取句柄；把 `runtime.startedAt` 改成另一个时间；第二段接住后打印 `e.code` → `'FORGE_CODE_STALE_HANDLE\n'`，Gateway 没收到调用；第三段重新 `forge.skill()` 后调用成功 |
| `a skill stopped between two runs makes the old handle fail in a way the code can catch` | `camera.look`（query） | 第一段取句柄，`forge.skills()` → `"['forge2-minimal']\n"`；把 `runtime.status` 改成 `'stopped'`；第二段接住后打印 `e.code` → `'FORGE_RUNTIME_STALE\n'`，记录的 `code` 相同 |
| `the time limit cancels the action that is running and records how it ended` | `base.move`（action，`hang`） | `timeoutMs: 300` → `interrupted` 为 `timeout`，错误以 `KeyboardInterrupt` 结尾，`ended` 为 `false`；收到 `POST /invocations/inv-1/cancel`；记录为 `stopped`、`cancelRequested: true` |
| `a stop abandons a running query` | `perception.locate`（query，`durationMs: 5000`） | `timeoutMs: 300` → 错误以 `KeyboardInterrupt` 结尾，`elapsedMs` < 2000；记录为 `stopped`、`cancelRequested: true` |
| `without an event stream the call waits by polling until the action ends` | `base.move`（action，`events: false`，`durationMs: 300`，返回 `{ arrived: true }`） | 输出 `"{'arrived': True}\n"` |
| `a query from forge_code has no client time limit, sends no timeout_ms and does not fetch the tool list again` | `camera.look`（query，`durationMs: 300`，`{ n: 1 }`）；`options` 为 `{ callTimeoutMs: 100 }` | 连调两次，输出 `"{'n': 1}\n"`；`GET /tools` 只有一次；`POST /tools/camera/look:invoke` 的请求体里没有 `timeout_ms` |
| `each conversation has its own variables and reset, and they do not wait for each other` | 无 | 对话 `a` 的 `x` 在 `b` 里是 `NameError`；`b` 的 `reset` 不影响 `a`；`a` 执行 `sleep(0.5)` 期间，`b` 的一段在 400 ms 内返回 |
| `codeDispose ends one conversation, or all of them` | 无 | `codeDispose('a')` 后 `a` 的进程不在、`b` 的还在；`codeDispose()` 后 `b` 的也不在 |
| `images in arguments are only summarised in the call record` | `motion.move`（query） | 传 `mask=Image("image/png", <8 字节 PNG>)` → 记录的 `arguments` 为 `{ mask: 'Image(image/png, 8 bytes)' }` |

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/code-run.test.mjs`
Expected: FAIL，`operations.codeRun is not a function`。

- [ ] **Step 3: 实现**

`images.ts`：`summarizeImages` 逐层走一遍值，把约定形状的图片对象（`type == 'image'`，`content_type` 和 `data` 都是字符串）换成字符串 `` `Image(${content_type}, ${Buffer.byteLength(data, 'base64')} bytes)` ``，别的原样保留。

`operations.ts`：

- `codePython()`：`ensureCodeVenv({ home: this.paths.home })`。
- 每个对话一项状态，按 session 存在一个 `Map` 里，第一次用到时建立：
  - `kernel`：`new CodeKernel({ python: () => this.codePython(), cwd: join(this.paths.runtime, 'code', <目录名>), dispatch })`。`python` 要写成这个箭头函数，测试替换的是实例上的 `codePython`。目录名是 session 里字母、数字、`_`、`-` 以外的字符都换成 `_`。
  - `queue`：同一个对话的 `codeRun` 在这一层也排队。
  - `calls`：正在执行的那一段代码的调用记录，没有代码在执行时为 `undefined`。
  - `specs`：每个 skill 最近一次 `tools` 请求取到的 `GatewayTool`，按工具 id 存。
- `codeRun(session, code, options)`：
  1. 轮到时 `calls = []`，调用 `kernel.run(code, { ...options, timeoutMs: options.timeoutMs ?? 300000 })`。`kernel.run` 拒绝时（例如 `FORGE_CODE_ENV_MISSING`、`FORGE_CODE_KERNEL`）原样抛出，由壳转成结果。
  2. 返回 `{ ...kernelResult, calls: <calls 里每一条的副本> }`，然后 `calls = undefined`。任务 8 里有的记录会在代码结束后继续变化，所以要给副本。
  3. 追加一条事件 `code.run`（与其它事件一样不等它写完），字段 `session`、`ok`、`elapsedMs`、`calls`（条数）、`failedCalls`（`failed`、`stopped`、`unknown` 的条数）、`images`（张数）、`interrupted`（没有时为 `null`）、`ended`、`variablesLost`。不记代码、参数和图片的内容。
- `codeDispose(session)`：有 session 时只 `dispose()` 这一项并删掉；没有时全部 `dispose()` 并清空。下一次 `codeRun` 会新建。
- `dispatch(method, params, signal)`：

  | `method` | 做什么 |
  |---|---|
  | `skills` | `this.list()` 的各行里 `runtime?.status === 'healthy'` 且 `runtime.forgeVersion === '2'` 的名字 |
  | `tools` | 先做下面的两项检查，再取 `this.gatewayTools(skill)`，连同 runtime 的 `startedAt` 存进这个对话的 `specs`，每项变成 `{ tool_id: toolId, semantics, description: raw.description, input_schema: raw.input_schema }` 答复；`gatewayTools` 抛出时用 `dispatchErrorOutcome(error, 'query')` |
  | `tool` | 按下面的步骤调用，结果记进调用记录 |
  | 其它 | `failed`，`code: 'FORGE_INTERNAL'`，`` message: `unknown request ${method}` `` |

- 两项检查，取 `this.runtimeStatus(skill)`：
  - 没有，或 `status !== 'healthy'`：`failed`，`code: 'FORGE_RUNTIME_STALE'`，`` message: `skill "${skill}" has no healthy runtime` ``。
  - `tool` 和 `start` 请求再看一项：这个对话 `specs` 里这个 skill 存的 `startedAt` 与 runtime 现在的不同（skill 在 `forge.skill()` 之后重启过，工具清单可能变了）：`failed`，`code: 'FORGE_CODE_STALE_HANDLE'`，`` message: `skill "${skill}" was restarted after forge.skill(); call forge.skill("${skill}") again` ``。
  - `forgeVersion !== '2'`：`failed`，`code: 'FORGE_CODE_FORGE_VERSION'`，`` message: `forge_code works with Forge 2 skills; "${skill}" is Forge ${forgeVersion ?? '1'}. Use forge_tool_call for it.` ``。
- 调用一个工具：
  1. 记下开始时间。做上面的检查（包括 `tool` 和 `start` 才做的那一项），没通过就是那个 `failed`。
  2. 取这个对话 `specs` 里这个工具的 `GatewayTool` 作为 `spec`（没有就不传）。工具的类别以 `spec.semantics` 为准，没有 `spec` 时才用请求里的 `semantics`：句柄可能是 skill 重启前取的，核心层的清单是最新的，路由、等待和判定要用同一个类别。查询：`this.toolCall(skill, tool, arguments, { wait: false, spec, signal })`，没有客户端时限，代码停止时请求被中止。动作和会话：`this.toolCall(skill, tool, arguments, { wait: false, spec })`；发出这一步很短，不可中止，仍用插件的 HTTP 时限。
  3. 第 2 步抛出：查询且 `signal.aborted` 时是 `stopped`，`message: 'the query was abandoned because the code was stopped'`，记录带 `cancelRequested`；否则 `dispatchErrorOutcome(error, semantics)`。
  4. 用 `settleDispatched(skill, 类别, 返回值, signal)` 判定。任务 8 的 `start` 也用它，同一份回执在两个入口得出同样的结论：
     - 返回值里有字符串的 `invocationId`，不管 HTTP 状态码是 200 还是 202、也不管类别：`this.invocationWait(skill, invocationId, 2_147_483_647, { signal, pollIntervalMs: 200 })` 等到终态，再 `invocationOutcome(…)`。等待抛出时判 `unknown`，`message` 用 `errorText(异常)`。等待的时限以这段代码的时限为准，所以这里传定时器允许的最大值。
     - 没有 invocation id、类别是查询：`queryOutcome(返回值)`。
     - 没有 invocation id、类别是动作或会话：`unknown`，`` message: `the gateway answered without an invocation id (HTTP ${httpStatus})` ``。
  5. 往 `calls` 里追加一条 `CodeCallRecord`：`arguments` 和 `details` 经过 `summarizeImages`；`elapsedMs` 从开始时间算起；有 `invocationId` 就带上；等待结果里有 `cancelRequested` 就带上。
- 判定结果变成答复，错误里都带上 `skill`、`tool`，有 `invocationId` 就带上：

  | 判定 | 答复 |
  |---|---|
  | `succeeded` | `{ ok: true, value: outputs }` |
  | `failed` | `kind: 'failed'`，带 `code`、`message`、`retryable`、`details` |
  | `stopped` | `kind: 'stopped'`，带 `message` |
  | `unknown` | `kind: 'unknown'`，`code` 缺省为 `'OUTCOME_UNKNOWN'`，带 `message` |

`index.ts` 导出 `CodeCallRecord`、`CodeRunResult`。

- [ ] **Step 4: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 221`、`# fail 0`、`# skipped 1`。

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/operations.ts packages/core/src/images.ts packages/core/src/index.ts tests/support/code.mjs tests/code-run.test.mjs
git commit -m "feat(core): codeRun runs Python per conversation and records every tool call"
```

---

### Task 8: 同时发出多个调用：`start`

**Files:**
- Modify: `packages/core/src/kernel.py`、`packages/core/src/kernel.ts`、`packages/core/src/operations.ts`
- Test: `tests/code-start.test.mjs`

**Interfaces:**
- Consumes: 任务 4 的 `_rpc`、句柄和参数编码；任务 5 把工具结果里的图片换成 `Image` 的函数；任务 7 的对话状态、`dispatch`、调用记录、`setupCode`、`eventLog`。
- Produces:

```ts
// kernel.ts, CodeKernelOptions
/**
 * Called when running code is told to stop (`ended` false), and when the process ends:
 * reset, dispose, exit or kill (`ended` true), whether or not code is running.
 * The run in progress returns, and a reset starts the new process, only after the promise settles.
 */
readonly onStop?: (ended: boolean) => Promise<void>
```

- 会话里：句柄的 `start(tool_id, *args, **kwargs)` 返回一个调用句柄（`Call`）。属性 `skill`、`tool`、`invocation_id`（查询为 `None`）；方法 `wait(timeout=None)`、`cancel()`、`done()`。
- 内核新发的五种请求：

| `method` | `params` | 成功时的 `value` |
|---|---|---|
| `start` | `{ "skill", "tool", "arguments", "semantics" }` | `{ "call": "<调用编号>", "invocation_id": "…" }`，查询没有 `invocation_id` |
| `wait` | `{ "call", "timeout_ms"? }` | 结束了：`{ "finished": true, "outputs": {…} }`；到了 `timeout_ms` 还没结束：`{ "finished": false }`。调用没成功时同 `tool` 的错误答复 |
| `cancel` | `{ "call" }` | `{ "status": "succeeded" \| "failed" \| "stopped" \| "unknown" }` |
| `poll` | `{ "call" }` | `{ "done": true }` 或 `{ "done": false }` |
| `release` | `{ "call" }` | `null`。Python 记下最终结果以后发，核心层随即丢掉这个调用的完整结果 |

- [ ] **Step 1: 写失败的测试** `tests/code-start.test.mjs`

`ok`、`ARM` 同任务 7；`record(result)` 把每条记录变成 `[tool, status, cancelRequested ?? false, startedEarlier ?? false]`。

| 测试名 | Gateway 的工具 | 断言 |
|---|---|---|
| `two started actions run at the same time and wait() returns their outputs` | `left.move`、`right.move`（action，各 `durationMs: 400`，返回 `{ arm: 'left' }`、`{ arm: 'right' }`） | 先后 `start` 两个再分别 `wait()`，打印两个结果和“总耗时 < 0.7 秒” → `"{'arm': 'left'} {'arm': 'right'} True\n"`；记录两条都是 `succeeded` |
| `a refusal raises at start and a failure raises at wait` | `base.move`（`http: 400`）、`gripper.pick`（action，失败 `TARGET_NOT_FOUND`） | 接住后打印 → `'start REFUSED\nwait TARGET_NOT_FOUND inv-1\n'`；记录两条都是 `failed` |
| `cancel() stops an action, and a session through stop when the gateway cannot cancel it` | `base.move`（action，`hang`）、`base.patrol`（session，`hang`，`cancel: 'unsupported'`） | 打印 `m.cancel(), p.cancel(), m.done()` → `stopped stopped True`；之后 `m.wait()` 抛 `ToolStopped`，`invocation_id` 为 `inv-1`；收到 `POST /invocations/inv-1/cancel` 和 `POST /invocations/inv-2/stop`；记录两条都是 `stopped`、请求过取消 |
| `wait(timeout) raises TimeoutError and leaves the call running` | `base.move`（action，`durationMs: 500`） | `wait(timeout=0.1)` 抛 `TimeoutError`，此时 `done()` 为 `False`；再 `wait()` 得 `{}`，`done()` 为 `True` |
| `a call handle stays usable in the next run, and the record follows the call` | `base.move`（action，`durationMs: 400`，`{ arrived: true }`） | 第一段只 `start`：`ok` 为 `true`，记录为 `[['running', 'inv-1']]`（状态和 invocation id）；第二段 `h.wait()` 输出 `"{'arrived': True}\n"`，记录为 `[['base.move', 'succeeded', false, true]]`；第三段再 `h.wait()`、`h.done()` → `"{'arrived': True} True\n"`（结果已经释放，由 Python 的缓存给出），记录为空 |
| `a stop cancels the calls that run in the background` | `base.move`（action，`hang`） | `start` 后 `sleep(30)`，`timeoutMs: 300` → 错误以 `KeyboardInterrupt` 结尾；收到 cancel；记录为 `[['base.move', 'stopped', true, false]]`；下一段 `h.wait()` 抛 `ToolStopped` |
| `reset and the end of a conversation cancel its running calls` | `base.move`（action，`hang`） | 对话 `a` 里 `start`，下一段带 `reset` 执行 `h` → `NameError`；收到 `inv-1` 的 cancel；记录为 `[['base.move', 'stopped', true, true]]`。对话 `b` 里 `start` 后 `codeDispose('b')` → 收到 `inv-2` 的 cancel；事件日志里有 `"session":"b","cancelled":1,"unconfirmed":[]` |
| `an abnormal receipt is judged the same way by a call and by start()` | `odd.ok`（action，`acceptStatus: 200`，`durationMs: 100`，返回 `{ n: 1 }`）、`odd.blind`（action，`noInvocationId: true`） | 打印 `arm.odd.ok()` 和 `arm.start("odd.ok").wait()` → `"{'n': 1} {'n': 1}\n"`；`arm.odd.blind()` 和 `arm.start("odd.blind")` 各自接住 `OutcomeUnknown` 后打印 → `'unknown\nunknown\n'` |
| `the end of a conversation logs actions whose stop was not confirmed, including ones accepted late` | `base.move`（action，`hang`，`acceptAfterMs: 300`，`cancel: 'ignored'`） | 对话 `b` 执行 `start("base.move")` 后 `sleep(30)`，对话 `c` 执行普通调用 `arm.base.move()`，都不等它们返回；100 ms 后（两个 POST 都已收到、202 都还没回）同时 `codeDispose('b')` 和 `codeDispose('c')` → `inv-1`、`inv-2` 各收到恰好一次 cancel；两条 `code.dispose` 事件各是 `cancelled: 1`，`unconfirmed` 里各有一条 `{ skill: 'forge2-minimal', tool: 'base.move', invocationId }`，两条的 `invocationId` 不同 |
| `a stop while start() waits for the gateway to accept still cancels the call` | `base.move`（action，`hang`，`acceptAfterMs: 300`） | `start` 后 `sleep(30)`，`timeoutMs: 100`，停止时 202 还没回来 → 错误以 `KeyboardInterrupt` 结尾；收到 `POST /invocations/inv-1/cancel`；记录为 `[['base.move', 'stopped', true, false]]` |
| `a query can be started too, and start() returns before it finishes` | `camera.look`（query，`durationMs: 300`，`{ n: 1 }`） | 打印“`start` 用时 < 0.2 秒”、`h.wait()`、`h.done()`、`h.invocation_id` → `"True {'n': 1} True None\n"` |

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/code-start.test.mjs`
Expected: FAIL，`AttributeError` 或 `FORGE_CODE_UNKNOWN_TOOL`（句柄还没有 `start`）。

- [ ] **Step 3: 实现 `kernel.ts` 的 `onStop`**

- 正在执行的代码被要求停止时（信号、时限、`dispose()`），在停止的那一刻调用 `onStop(false)`。有 `call` 在等答复时，等这些 `dispatch` 和这个 promise 都结束了，才答复 `interrupted`；没有时照常发 `SIGINT`。这次 `run()` 的结果也要等这个 promise 结束。
- 进程结束时调用 `onStop(true)`，不管有没有代码在执行：`reset` 结束旧进程时、`dispose()`、进程自己退出、被杀。正在执行的那一次 `run()` 等它结束再返回；`reset` 等它结束再启动新进程。
- `onStop` 拒绝时当作结束，不影响别的。

- [ ] **Step 4: 实现会话一侧（`kernel.py`）**

- 句柄的 `start(tool_id, *args, **kwargs)`：参数规则和工具不存在时的报错同 `.call`；`_rpc('start', {...})`，返回 `Call`。Gateway 拒绝受理的动作和会话在这里就抛 `ToolError`；查询的拒绝随结果一起到，在 `wait()` 时抛。
- `Call.wait(timeout=None)`：
  - 已经有结果时直接返回，或者重新抛同一种异常；
  - 否则 `_rpc('wait', {'call': 编号})`，给了 `timeout` 时加 `'timeout_ms': int(timeout * 1000)`；
  - `finished` 为假：抛 `TimeoutError(f'{skill} {tool} has not finished after {timeout} s')`，调用继续；
  - 为真：把 `outputs` 里的图片换成 `Image`（名字前缀 `"<skill> <tool>"`），记下结果，返回。`_rpc` 抛的 `ToolError` 及其子类也记下再抛；`KeyboardInterrupt` 不记。
  - 记下最终结果以后（成功或 `ToolError`），发 `_rpc('release', {'call': 编号})`，让核心层丢掉完整结果。之后的 `wait()`、`done()` 都用自己记下的。
- `Call.cancel()`：`_rpc('cancel', {'call': 编号})['status']`。
- `Call.done()`：已经有结果时为 `True`；否则 `_rpc('poll', {'call': 编号})['done']`。
- `repr(Call)` 写出 skill、工具、invocation id，以及有结果时的状态。具体排版由实现者决定。

- [ ] **Step 5: 实现核心层一侧（`operations.ts`）**

每个对话的状态再加三样：

- `started`：这个进程里用 `start` 发出的调用，按调用编号存。编号是 `c1`、`c2`……，每个对话自己数。
- `pending`：没有代码在执行时结束的调用的最终记录，下一段代码开始时并进它的 `calls`。
- 交给 `CodeKernel` 的 `onStop`（见下）。

一个发出的调用（释放之前）记着：`skill`、`tool`、`semantics`、`arguments`（摘要后）、`invocationId`、开始时间、一个 `AbortController`、`settled`（判定结果的 promise）、`outcome`（结束后才有）、是否请求过取消、在发出它的那段代码的记录里的那一条，以及那段代码的 `calls` 数组本身。

`start` 请求：

1. 检查（同任务 7，包括 `tool` 和 `start` 才做的那一项），没通过：答复那个 `failed`，记录里加一条。
2. 查询（类别的取法同任务 7 第 2 步）：不等，后台执行 `this.toolCall(skill, tool, arguments, { wait: false, spec, signal: <这个调用的 controller.signal> })`，`settled` 是任务 7 第 3 步和 `settleDispatched(…, <controller.signal>)` 的判定；回执里意外带了 invocation id 时，由这个调用负责跟踪和取消。中止引起的抛出判 `stopped`（`'the query was abandoned'`）。查询只有一次答复，被拒绝时在 `wait()` 抛。
3. 动作和会话：等 `this.toolCall(skill, tool, arguments, { wait: false, spec })` 返回。抛出时按 `dispatchErrorOutcome` 判定；回执里没有 invocation id 时按 `settleDispatched` 的规则判 `unknown`。这两种都答复错误（`start` 抛异常），记录里加一条。有 invocation id 时，`settled` 是 `settleDispatched(…, <controller.signal>)`。
4. 登记进 `started`，往当前的 `calls` 里加一条 `status: 'running'` 的记录。
5. 看这次 `start` 请求自己的 `signal`。动作和会话要等发出请求返回，这段时间里代码可能已经被停止、进程可能已经退出，而 `onStop` 当时扫描 `started` 看不到这个调用。`signal` 已经中止时：标记请求过取消，`controller.abort()`，等 `settled`（最多 5 秒）再往下。
6. 答复 `{ call: 编号, invocation_id }`。

一个发出的调用结束时（`settled` 有了结果）：记下 `outcome`，算出最终的记录字段（`elapsedMs` 从开始时间算起；请求过取消、或等待结果里有 `cancelRequested` 时带 `cancelRequested`）。然后：

- 发出它的那段代码还在执行（当前的 `calls` 就是它的那个数组）：就地改那一条。
- 否则加一条带 `startedEarlier: true` 的最终记录：有代码在执行时加进当前的 `calls`，没有时加进 `pending`。

`wait` 请求：

- 已经结束：成功答复 `{ finished: true, outputs }`，否则答复错误（同 `tool`，带 `skill`、`tool`、`invocationId`）。
- 没结束：等 `settled`，给了 `timeout_ms` 时最多等这么久，到时答复 `{ finished: false }`。等待期间代码被停止时（`signal` 中止），继续等 `settled`：停止时 `onStop` 会取消它。

`cancel` 请求：还没结束时标记请求过取消，`controller.abort()`（动作和会话由任务 2 的等待发出取消、不支持时改发停止，最多等 5 秒；查询的请求被中止）；等 `settled`，答复 `{ status: outcome.kind }`。

`poll` 请求：答复 `{ done: outcome !== undefined }`。

`release` 请求：丢掉这个调用的 `outputs`、错误详情、`settled`、`AbortController` 和对那段代码记录的引用，只留最终状态（`outcome.kind`），之后的 `poll`、`cancel` 用它答复。不能更早丢：停止时 Python 可能根本没收到结果。没有 `release` 的调用（发出后从来没等过）照旧留到进程结束。

`onStop(ended)`：`started` 里还没结束的，全部标记请求过取消并 `abort()`，等它们的 `settled` 都结束。`ended` 为真时再清空 `started`：进程已经换了，旧的调用句柄不会再来。

`codeRun`：轮到时 `calls` 先放进 `pending` 里的记录，再清空 `pending`。

`codeDispose(session)`：从开始到 `dispose()` 返回，凡是在这期间结束、且请求过取消的调用，都收进一个按调用去重的集合，包括三种：`onStop(true)` 取消的后台调用；202 迟到、按第 5 步登记后马上取消的调用；正在等的普通调用（任务 7 的 `tool` 请求，它的记录带 `cancelRequested`）。不能在 `dispose()` 之前拍快照，那时迟到的调用还不在 `started` 里。`dispose()` 返回时这些都已经处理完：正在执行的那段代码要等所有在途请求返回才结束，第 5 步也会等到取消有了结果。然后追加事件 `code.dispose`，字段依次为 `session`、`cancelled`（集合的条数）、`unconfirmed`（其中最终结果为 `unknown` 的，每条 `{ skill, tool, invocationId }`）。对话结束时没有人看调用记录，停没停住只能从这里查。

- [ ] **Step 6: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 232`、`# fail 0`、`# skipped 1`。

- [ ] **Step 7: 提交**

```bash
git add packages/core/src/kernel.py packages/core/src/kernel.ts packages/core/src/operations.ts tests/code-start.test.mjs
git commit -m "feat(core): start several tool calls at once and cancel calls left running"
```

---

### Task 9: DSH 工具 `forge_code`

**Files:**
- Create: `packages/skill/src/code.ts`
- Modify: `packages/skill/src/images.ts`、`packages/skill/src/tools.ts`、`packages/skill/src/index.ts`、`types/shims.d.ts`、`tests/usage.test.mjs`、`tests/bootstrap.test.mjs`、`tests/sse-wait.test.mjs`
- Test: `tests/code-tool.test.mjs`

**Interfaces:**
- Consumes: `ForgeOperations.codeRun`、`codeDispose`、`CodeRunResult`、`CodeCallRecord`、`ResultImage`、`ForgeError`。
- Produces:

```ts
// images.ts
/** Save images as DSH attachments. A refusal is returned as text: the work that produced them has already run. */
export async function saveImages(ctx: Context, images: readonly ResultImage[]):
  Promise<{ readonly images: readonly ImageAttachmentRef[] } | { readonly imageError: string }>

// code.ts
export const CODE_TOOL_DESCRIPTION: string
/** The text of a forge_code result: output, error, notes, the call record when it is needed, the images. */
export function formatCodeResult(result: CodeRunResult, imageError?: string): string
/** Register forge_code; returns its disposer. */
export function registerCodeTool(ctx: Context, operations: ForgeOperations): () => void
/** End the Python session of a conversation when DSH disposes its agent; returns the disposer. */
export function endSessionsWithAgents(ctx: Context, operations: Pick<ForgeOperations, 'codeDispose'>): () => void
```

- [ ] **Step 1: 写失败的测试** `tests/code-tool.test.mjs`

测试环境：`register('../scripts/support/stub-loader.mjs', import.meta.url)` 之后动态导入 `packages/skill/lib/tools.js` 和 `code.js`（同 `tests/images.test.mjs`）。帮手 `forgeCode(codeRun, store = STORE)` 用一个只有 `tools.register` 和 `get` 的假 `ctx` 调用 `registerForgeTools(ctx, { operations: { codeRun }, roots: [] })`，返回注册的 `forge_code` 定义；`store` 为 `null` 表示没有附件库。`RESULT = { ok: true, output: 'hi\n', images: [], variablesLost: false, ended: false, elapsedMs: 5, calls: [] }`。`STORE.saveImages` 把每个输入变成 `{ attachmentId: 'id-<name>', mediaType, bytes, width: 1, height: 1, name }`。

| 测试名 | 断言 |
|---|---|
| `forge_code runs the code in the session of its conversation, with reset, time limit and signal` | `execute({ code: 'print("hi")', reset: true, timeout_ms: 1000 }, { callId: 'c1', agent: { id: 's1' }, signal })` 调用 `codeRun('s1', 'print("hi")', { reset: true, timeoutMs: 1000, signal })`；`render` 得到 `[{ type: 'text', text: 'hi' }]`；没有 `agent` 时 session 是 `'default'`，选项是 `{ reset: false, signal }`；`tool.timeoutMs` 为 `undefined` |
| `shown images follow the text as image blocks and are listed in it` | 结果里有一张 `top view` 时，`render` 的块类型是 `['text', 'image']`，文字是 `'hi\n[images] 1: top view'`，图片块的 `attachment.attachmentId` 是 `'id-top view'` |
| `the rest of the result is still returned, with the reason, when there is no attachment store` | `render` 只有一个文字块 `'hi\n[images not shown: no attachment store is available]'` |
| `the rest of the result is still returned, with the reason, when the store refuses them` | 附件库抛 `Error('Image batch exceeds the limit.')` 时，文字是 `'hi\n[images not shown: Image batch exceeds the limit.]'` |
| `a session that cannot start is a result, not a thrown error` | `codeRun` 抛 `ForgeError('FORGE_CODE_ENV_MISSING', 'no uv or Python interpreter found')` 时，结果值 `ok` 为 `false`、`code` 为 `'FORGE_CODE_ENV_MISSING'`，`render` 是 `'FORGE_CODE_ENV_MISSING: no uv or Python interpreter found'` |
| `the code is shown on the call card` | `presentCall({ code: 'x = 1' })` 等于 `{ card: 'generic', kind: 'execute', title: 'forge_code', rawInput: 'x = 1' }` |
| `the text of a result: output, error, then one note per thing to know` | 空输出时是 `'(no output)'`；`interrupted: 'aborted'` 时是 `'hi\n[stopped: the call was cancelled]'`；`ok: false`、`error`、`interrupted: 'timeout'`、`ended`、`variablesLost` 同时出现时，依次是输出、错误、`[stopped: the time limit was reached]`、`[the Python session ended; its variables are gone]`、`[the Python session was restarted before this code; earlier variables are gone]` |
| `the call record is listed when a call did not succeed or is still running` | 见下面的期望文字 |
| `finalizeContent puts the result back when DSH aborted the call, and leaves other results alone` | 在 `{ callId: 'c1', agent: { id: 's1' }, signal: AbortSignal.abort() }` 下执行后：用 `agent.id` 为 `'s2'` 调用 `finalizeContent` 得到 `undefined`；用 `'s1'` 调用、结果带 `error.info.code === 'ABORTED'` 时，得到 `[{ type: 'text', text: '<error>\n[stopped: the call was cancelled]' }]`；正常结束的调用（`isError: false`）得到 `undefined` |
| `ending a conversation ends its Python session` | 触发 `agent/disposed`（参数 `{ agent: { id: 's1' } }`）后 `codeDispose` 收到 `'s1'`；`endSessionsWithAgents` 返回的函数注销监听 |

调用记录的期望文字。`calls` 依次是：`camera.look` 成功；`manipulation.pick` 失败（`GRASP_SLIPPED_OR_EMPTY`，可重试，`details: { width: 0 }`，`inv-7`）；`motion.home` 结果未知（请求过取消，`inv-8`）；`motion.move_pose` 成功（`inv-5`，`startedEarlier`）；`base.patrol` 还在执行（`inv-9`）。`formatCodeResult({ ...RESULT, output: '', calls })` 等于：

```text
[calls]
1. dual-arm camera.look succeeded 85 ms args {"camera":"top"}
2. dual-arm manipulation.pick failed 2310 ms invocation inv-7 args {"target":"obj-1"}
   error GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] details {"width":0}
3. dual-arm motion.home unknown 5004 ms invocation inv-8 cancel requested args {}
   error cancellation of inv-8 was not confirmed
4. dual-arm motion.move_pose succeeded 3000 ms invocation inv-5 started earlier args {"arm":"left"}
5. dual-arm base.patrol running 1200 ms invocation inv-9 args {"loop":true}
```

只有第 1 条时结果是 `'hi'`，不附记录；只有第 5 条时附上，只列这一条；只有第 1 条、但 `interrupted: 'aborted'` 时也附上，结果是 `'hi\n[stopped: the call was cancelled]\n[calls]\n1. dual-arm camera.look succeeded 85 ms args {"camera":"top"}'`；只有第 1 条、带 `cancelRequested` 时也附上。

- [ ] **Step 2: 运行，确认失败**

Run: 构建，然后 `node --test tests/code-tool.test.mjs`
Expected: FAIL，`Cannot find module … packages/skill/lib/code.js`。

- [ ] **Step 3: 实现**

`images.ts`：把 `storeImages` 里“取附件库、`saveImages`、接住异常”的部分拆成 `saveImages`；`storeImages` 改成 `extractImages` 之后调用它，把返回的对象并进结果。没有附件库时 `imageError` 是 `'no attachment store is available'`，附件库拒收时是它给的原因。`tests/images.test.mjs` 不改，必须仍然通过。

`code.ts`：

- `formatCodeResult(result, imageError)`：下面各段用 `\n` 连起来，一段都没有时返回 `'(no output)'`：
  1. `output` 去掉结尾的一个换行，非空时；
  2. `error`，有时；
  3. `interrupted` 为 `'timeout'` 时 `[stopped: the time limit was reached]`，为 `'aborted'` 时 `[stopped: the call was cancelled]`；
  4. `ended` 时 `[the Python session ended; its variables are gone]`；
  5. `variablesLost` 时 `[the Python session was restarted before this code; earlier variables are gone]`；
  6. 调用记录：`calls` 不为空，且下面任一成立时附上：`!ok`；有 `interrupted`；有一条 `status !== 'succeeded'`；有一条带 `cancelRequested`。代码接住了停止、动作又恰好做完时，模型也要能看到它做完了。格式见上面的期望文字：每条一行 `<序号>. <skill> <tool> <status> <elapsedMs> ms`，依次可选加 ` invocation <id>`、` cancel requested`、` started earlier`，最后 ` args <JSON>`；`failed`、`stopped`、`unknown` 的再接一行 `   error `，后面是 `<code>: `（有时）、`message`、` [retryable]`（可重试时）、` details <JSON>`（有时）；
  7. 有图片且没有 `imageError` 时 `[images] 1: <名字>; 2: <名字>`；
  8. 有 `imageError` 时 `[images not shown: <imageError>]`。
- 参数：`code`（`string`，必填，`'Python source to run in the session'`）、`reset`（`boolean`，`'Restart the session of this conversation first: running calls are cancelled and every variable is lost'`）、`timeout_ms`（`integer`，`'Time limit for this code in milliseconds (default 300000)'`）。不声明 `timeoutMs`，DSH 对没有声明的工具不设时限。
- `execute(args, exec)`：session 取 `exec.agent?.id`，没有就用 `'default'`；`codeRun(session, args.code, { reset: args.reset === true, timeoutMs（给了才带）, signal: exec.signal })`；有图片时 `saveImages`；结果值 `{ ok, text: formatCodeResult(…), images（存成功时才带） }`。`codeRun` 抛 `ForgeError` 时结果值 `{ ok: false, code, text: message }`，其它异常 `code` 为 `'FORGE_INTERNAL'`。结果值按 `` `${session}:${exec.callId}` `` 存进一个 `Map`，再返回。
- `output`：`schema` 为 `{ type: 'object', additionalProperties: true }`；`render` 输出一个文字块（`value.text`），后面每个 `value.images` 一个图片块。
- `finalizeContent(exec, result)`：按同样的键取出并删掉那一项。`result.error?.info?.code === 'ABORTED'` 且取到了，返回 `render` 对它的输出；否则返回 `undefined`。
- `presentCall(args)`：`{ card: 'generic', kind: 'execute', title: 'forge_code', rawInput: args.code }`。
- `endSessionsWithAgents`：`return ctx.on('agent/disposed', ({ agent }) => { void operations.codeDispose(agent.id) })`。
- `CODE_TOOL_DESCRIPTION` 全文：

```text
Run Python in a persistent session that belongs to this conversation: variables, imports and functions stay between calls; other conversations have their own. The session calls the tools that running Forge 2 skills expose through their Gateway, the same tools as forge_tool_call; start a skill with forge_runtime_start first. forge.skills() lists the running skills; s = forge.skill(name) returns a handle; print(s) lists its tools; help(s.<tool_id>) shows one tool's parameters. s.<tool_id>(**arguments) or s.call(tool_id, **arguments) invokes a tool, waits until it has finished and returns its outputs unchanged, so check any status field the tool documents. s.start(tool_id, **arguments) returns a Call at once: start several to run them at the same time, then call.wait(timeout=None) for the outputs, call.cancel() to stop one, call.done() to check; a Call stays usable in later forge_code calls. Start a session tool that never ends by itself with start() and cancel it when done. A tool that fails raises ToolError (code, message, retryable, details, invocation_id); OutcomeUnknown (the result could not be confirmed) and ToolStopped (the action was stopped elsewhere) are subclasses. Catch them or let them end the code. When the user stops the call or the time limit is reached, the code receives KeyboardInterrupt and the running calls are cancelled. When the code fails or a tool call does not succeed, the result lists every tool call with its outcome, including errors the code caught. An image in tool outputs is an Image object: pass it to another tool, or call show(x) to see it. Only images passed to show(x) are returned, whether a tool produced them or the code did; a final expression echoes text only. The session has its own virtual environment: install a package with subprocess.run([sys.executable, "-m", "pip", "install", name]). Returns what the code wrote, the value of a final expression and any error. reset=true restarts this conversation's session, cancels its running calls and clears its variables. May move real hardware.
```

`tools.ts`：`registerForgeTools` 返回的数组末尾加 `registerCodeTool(ctx, ops)`。

`index.ts`：`ctx.effect(() => endSessionsWithAgents(ctx, operations))`。卸载时先 `await operations.codeDispose()`、再 `operations.runtime.stopAll()`（把现有停 runtime 的那个 effect 改成这样，整体 `void`）：先取消对话里还在执行的调用、写好日志，再停 skill。

`types/shims.d.ts`：

- `@deepseek-ai/cordis` 的 `Context` 加 `on(name: string, listener: (...args: any[]) => unknown, options?: { prepend?: boolean }): () => void`。
- `@deepseek-ai/dsh-tools` 加 `ToolRunContext`（`callId`、`agent?: { id }`、`signal`）、`ToolExecutionOutcome`（`content`、`isError?`、`error?: { message; info?: { code? } }`）、`ToolCallView`（`card: 'generic'`、`title`、`kind?`、`rawInput?`）。`DefineToolOptions` 和 `ToolDefinition` 加可选的 `presentCall(args)` 和 `finalizeContent(exec, result)`，`execute` 的第二个参数改成 `ToolRunContext`。

现有测试：`tests/usage.test.mjs`、`tests/bootstrap.test.mjs`、`tests/sse-wait.test.mjs` 用 `apply` 挂载整个插件，它们伪造的 `ctx` 各加 `on: () => () => undefined`。

- [ ] **Step 4: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 242`、`# fail 0`、`# skipped 1`。

- [ ] **Step 5: 提交**

```bash
git add packages/skill/src/code.ts packages/skill/src/images.ts packages/skill/src/tools.ts packages/skill/src/index.ts types/shims.d.ts tests/code-tool.test.mjs tests/usage.test.mjs tests/bootstrap.test.mjs tests/sse-wait.test.mjs
git commit -m "feat(skill): forge_code tool with one Python session per conversation"
```

---

### Task 10: 提示词和文档

**Files:**
- Modify: `packages/skill/src/usage.ts`、`packages/skill/src/development.ts`、`docs/usage.md`、`docs/usage_en.md`、`README.md`、`README_zh.md`、`docs/security.md`、`docs/skill-development.md`
- Test: `tests/usage.test.mjs`

**Interfaces:**
- Consumes: 任务 9 的工具名和行为。
- Produces: 无。

- [ ] **Step 1: 写失败的测试**。在 `tests/usage.test.mjs` 第一个测试的末尾加：

```js
  assert.match(skills[0].content, /forge_code/)
  assert.match(tools.text, /forge_code/)
  assert.match(rules.text, /Outside forge_code, a failed forge call/)
  assert.match(rules.text, /Inside forge_code/)
  assert.match(rules.text, /OutcomeUnknown/)
  assert.match(rules.text, /KeyboardInterrupt/)
  assert.match(skills[1].content, /forge_code/)
```

已有的断言 `/FINAL for the turn/` 要继续通过。

- [ ] **Step 2: 运行，确认失败**

Run: `node --test tests/usage.test.mjs`
Expected: FAIL，第一条新断言不匹配。

- [ ] **Step 3: 改 `usage.ts`**

- `USAGE_SKILL_CONTENT` 的表里，在 `command the robot / run a query` 那一行后面加：

  ```text
  | run several tool calls with decisions between them, or work on tool results in Python | \`forge_code\` (a persistent Python session per conversation; \`start()\` runs calls at the same time; \`show(x)\` returns an image) |
  ```

- `USAGE_SYSTEM_SECTION` 在 `never retry an unknown outcome; real skills may move hardware.` 后面加：

  ```text
  For a task that needs several gateway tool calls with decisions between them, use forge_code: a persistent Python session per conversation where forge.skill(name) gives a running skill's tools, a failed tool raises ToolError, and show(x) returns an image.
  ```

- `RUNTIME_RULES_SECTION`：
  - 第一条开头改成 `- Outside forge_code, a failed forge call or a failed instruction is FINAL for the turn.`，其余不变；
  - 第二条里的 `or re-run the same call with adjusted parameters` 改成 `or, outside forge_code, re-run the same call with adjusted parameters`；
  - 在最后一条之前加：

  ```text
  - Inside forge_code, what to do after a failure is your decision: a ToolError, OutcomeUnknown or ToolStopped raised by a tool, or an error in your own Python, can be handled in the code or in a new forge_code call with a different approach or adjusted parameters. After OutcomeUnknown, check the state with read-only tools before sending further actions. KeyboardInterrupt means the user or the time limit stopped the code: report where it stopped and, from the call record, whether each action stopped. If a call was not confirmed as stopped, tell the user; stopping the skill (forge_runtime_stop with force) needs their explicit instruction. Repairing the runtime stays forbidden.
  ```

- [ ] **Step 4: 改 `development.ts`**。在 `Returning images:` 那一段后面加：

```text
forge_code: the model's Python calls these same tools. A failure at the protocol level (a ToolError with code
and retryable) raises in the code; a status written into outputs is returned to the code as data. A tool that
takes an image receives the same object shape it would return. A tool message is limited to 1 MiB by default,
so write large data such as point clouds to a file and return its path.
```

- [ ] **Step 5: 改用户文档**，中文和英文两份内容一致：

| 文件 | 写什么 |
|---|---|
| `docs/usage.md`、`docs/usage_en.md` | “在对话中使用”的表里加一行（目标“连续调用多个工具”，工具 `forge_code`）。表后加一小节 `forge_code`：每个对话一个会话；什么时候用它、什么时候用 `forge_tool_call`；`forge.skills()`、`forge.skill(name)`、`print(句柄)`、`start()` 的例子；工具失败抛 `ToolError`，可以 `try`/`except`，出过问题时结果里附调用记录；点停止或超时时代码收到 `KeyboardInterrupt`，还在执行的调用被请求取消，停不住的用 `forge_runtime_stop`（`force`）或 `forge stop <skill> --force`；`show(x)` 才会把图片给模型；可以用 pip 装包；`reset` 清空这个对话的变量 |
| `README.md`、`README_zh.md` | “使用示例”的表里加一行：目标“写一段代码连续调用工具”，提问示例，主要工具 `forge_code` |
| `docs/security.md` | 在“3. 执行”里加一条：`forge_code` 在宿主上以当前用户的权限执行模型写的 Python，可以安装第三方库；没有沙箱，也不做安全检查，模型代码可以接住任何工具异常、继续发调用；它通过 Gateway 调用的工具可能让真机运动 |
| `docs/skill-development.md` | 在“工具返回图片”后面加：工具收图片参数时用同一种形状；想让 `forge_code` 里的代码在失败时抛异常，就在协议层报失败；大数据写成文件、返回路径 |

- [ ] **Step 6: 运行，确认通过**

Run: 构建，然后 `node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"`
Expected: `# pass 242`、`# fail 0`、`# skipped 1`。

- [ ] **Step 7: 提交**

```bash
git add packages/skill/src/usage.ts packages/skill/src/development.ts docs/usage.md docs/usage_en.md README.md README_zh.md docs/security.md docs/skill-development.md tests/usage.test.mjs
git commit -m "docs: describe forge_code to the model, to users and to skill authors"
```

---

### Task 11: 收尾检查

**Files:** 无新增。

- [ ] **Step 1: 从干净状态构建并跑全部测试**

```bash
rm -rf packages/core/lib packages/skill/lib
(cd packages/core && ../../node_modules/.bin/tsc -p . && cp src/kernel.py lib/kernel.py) && (cd packages/skill && ../../node_modules/.bin/tsc -p . && node ../../scripts/build-client.mjs)
node --test tests/*.test.mjs 2>&1 | grep -E "^# (pass|fail|skipped)"
```

Expected: `# pass 242`、`# fail 0`、`# skipped 1`。

- [ ] **Step 2: 发布校验**

Run: `node scripts/prepare-publish.mjs >/dev/null && node scripts/verify-release.mjs && ls dist/publish/@x-era/forge-core/lib/kernel.py`
Expected: `release verification passed`，并列出 `kernel.py`。

- [ ] **Step 3: 确认没有改不该改的**

Run: `git status --short && git diff --stat feature/tool-call-images..HEAD -- packages/cli packages/mcp`
Expected: 只剩三个未提交的设计和计划文档；`packages/cli`、`packages/mcp` 没有任何改动。

- [ ] **Step 4: 向用户报告还没验证的部分**

以下几项这份计划的测试覆盖不到，如实告诉用户：

- 没有在真实的 DSH 里跑过 `forge_code`：图片入库、用户点停止后 `finalizeContent` 补回内容（特别是图片块）、插件级的 `ctx.on('agent/disposed')` 能否收到所有对话的结束、对话压缩或清空之后 session id 变不变。
- 没有对真实的 Gateway 测过取消、停止和轮询；Gateway 自己的超时到了以后报 `stopped` 还是 `failed` 也没查到。
- 没有用真实的 `uv` 或系统 Python 建过虚拟环境（测试里的命令是假的）。
- `forge-image-probe` 只看过源码，还没有用 `forge_code` 实际调用过。
