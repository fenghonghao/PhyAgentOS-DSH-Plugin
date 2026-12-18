# `forge_code` 设计：在持久的 Python 会话里调用机器人工具

状态：设计稿。2026-12-17 按外部审查和用户的决定修订，2026-12-18 按代码审查修订（见第 7 节）。未提交。

## 1. 要做什么，为什么

给 Forge 的 DSH 插件加一个工具 `forge_code`。模型把一段 Python 交给它执行。这段代码运行在一个一直保留变量的会话里，可以调用正在运行的 skill 通过 Gateway 暴露的工具。

现在模型每调用一次机器人工具就要一轮往返（`forge_tool_call`）。“定位、规划、抓取、判断抓住没有、放下”要五六轮，每一轮都重发一遍上下文。有了 `forge_code`，这些可以写在一段代码里一次跑完，中间用普通的 `if` 和循环做判断。工具出错时抛异常，代码可以接住自己处理，没接住就停下；不管哪种，模型都看得到每次调用的结果。

这是 Fast-RUA 和 PyRUA-Lean 让通用大模型直接驱动机械臂的做法。本设计把同样的交互方式接到 Forge 上。

使用者是 DSH 里的模型。新的双臂抓取技能另行设计，不在本文范围内。

## 2. 它在哪一层

```
模型
 │
DSH 宿主（对话循环、工具注册、把文字和图片交给模型）
 │
① DSH 壳   packages/skill   定义 forge_* 工具的名字、参数、描述，渲染结果
 │
② 核心层   packages/core    ForgeOperations：装 skill、启停 runtime、调用工具
 │  HTTP
③ Gateway（skill 里的一个节点）  GET /tools 列出工具，POST :invoke 调用
 │
④ skill 的其它节点（运动、感知、相机……）  真正干活，图片也在这里产生
 │
机器人 / 仿真
```

①② 是本插件，③④ 属于 skill 包。

`forge_code` 向上在 ① 注册成一个 DSH 工具；向下只接 ③ 的工具接口，并且走 ② 里已有的 `ForgeOperations.toolCall`，也就是 `forge_tool_call` 背后那个函数。它不碰 Dora、节点、相机。

两个参考项目都是三层，本设计只做中间那一层：

| 层 | Fast-RUA | PyRUA-Lean | 本设计 |
|---|---|---|---|
| 对话和工具 | `python` + `finish` | `python` 或 `run_program`，加 `finish` | DSH 已有；只加 `forge_code` |
| 内核，只跑代码 | 持久命名空间，收集输出，末行表达式回显 | 同样做法 | **`forge_code` 要做的就是这层** |
| 机器人接口 | `robot.*`，在宿主侧实现，含 `look()` | `robo.*`，每种机器人一个适配类，含 `show()` | skill 的 Gateway 工具，由 skill 定义 |

Fast-RUA 的内核文件里没有一行与机器人或图片有关的代码，所以同一个内核能配多套仿真环境。本设计同理：内核不认识任何具体的 skill。

## 3. 目标、不做的事、绝不能出现的事

### 目标

1. 一个工具；每个 DSH 对话一个会话。变量、函数、`import` 在同一个对话的多次调用之间保留，不同对话互不影响。会话不按 skill 分。
2. 会话里能调用所有正在运行的 skill 的 Gateway 工具，范围与 `forge_tool_call` 完全相同。
3. 工具调用失败时抛异常。代码可以用 `try`/`except` 接住自己处理，没接住就停下。
4. 代码可以把图片交给模型，交哪些由代码决定。图片可以是工具返回的，也可以是代码自己生成的（例如把点云处理成一张图）。
5. 工具返回的图片可以传给别的工具。
6. 模型可以自己重置会话。
7. 用户点停止或超时的时候尽力而为：打断代码，请求取消正在执行的动作，结果里如实说明停没停住。
8. 在 CI 验证的宿主版本 DSH 0.2.2-rc.1 上可用。
9. 内核运行在自己的 Python 虚拟环境里，模型可以自己往里安装需要的库。
10. 工具调用的失败，模型全部看得到，代码自己接住的也一样（第 6.4 节的调用记录）。
11. 一段代码可以同时发出多个工具调用，再分别等结果（`start`，第 6.2 节）。

### 不做

- 不用 DSH 自带的 PTC（`run_code`）。
- 不在内核里取帧，不连 Gateway 的 WebSocket。图片要么由 skill 的工具返回，要么由模型的代码自己生成（第 6.5 节）。
- 不把管理操作（启停 runtime、安装 skill、改配置）放进会话。这些仍是模型直接调用的 `forge_*` 工具。
- 不提供 `finish` 工具。任务做完模型自己会停。
- 不做沙箱，实验环境用不着（用户定）。
- 不做安全检查：不拦截模型代码里的后续调用，不加动作锁，不限制 `try`/`except`/`finally`。停止和取消尽力而为（用户定）。
- 不做 CLI 和 MCP 的入口。能力放在核心层，以后要加只需要加壳。
- 不给具体的 skill 写专用的 Python 封装。skill 的工具长什么样，会话里就是什么样。
- 不预装、不预先导入任何第三方库。需要什么由模型自己安装、自己 `import`（第 6.6 节）。
- 不限制一段代码返回多少张图片、打印多少内容。返回太多是模型或 skill 设计者的行为，插件不做约束。
- 第一版只支持 Forge 2 的 skill。在 `forge_code` 里取 Forge 1 skill 的句柄会得到明确的报错；这些 skill 仍然可以用 `forge_tool_call`。
- 不新增强制停止的手段。停不下来的调用，用现有的“停掉整个 skill”来停（第 6.4 节“中断”）。

### 绝不能出现

- 用户点了停止、到了时限、`reset` 或对话结束，这个对话还在执行的调用却没有被请求取消。
- 代码打印的内容或底层库的报错丢失，包括进程崩溃之前的。
- 内核进程出事，连带 DSH 进程崩溃。
- 结果未知的动作被插件自动重发。
- 工具在协议层报了失败，代码里却没有抛异常。
- 工具调用失败了，模型却看不到，包括代码自己接住了的。
- 经 `forge_code` 或 `forge_tool_call` 返回的图片以 base64 文字的形式进入模型的上下文，包括调用记录里的参数和错误详情。
- 内核里出现针对某个 skill 或某台机器的逻辑和参数。

## 4. 约束

- **仓库约定**：能力只放在 `packages/core` 的 `ForgeOperations`，三个壳（DSH、CLI、MCP）只做适配。见 `packages/skill/src/tools.ts` 开头的说明。
- **宿主版本**：CI 用 `@deepseek-ai/dsh@0.2.2-rc.1` 做冒烟验证（`.github/workflows/ci.yml`）。只能用这个版本已有的宿主接口：`defineTool` 的 `execute(args, exec)`、`exec.signal`、`exec.agent`、`exec.callId`、`output.render`、`presentCall`、`finalizeContent`，`ctx.get('attachments').saveImages()`，以及 `ctx.on('agent/disposed')`。`types/shims.d.ts` 里还没有其中大部分的声明，要补。
- **宿主中止**：用户点停止时，DSH 先等工具自己返回，再把结果整个换成一句 `Error: tool call aborted`。只有 `finalizeContent` 能把内容换回去（第 6.4 节“中断”）。
- **Forge 版本**：本项目锁定 Forge 2.x。第 6.4 节的成败判定规则只对着 Forge 2 的 Gateway 核实过。
- **Node**：`engines` 要求 22 以上，CI 用 24。
- **Python**：`kernel.py` 自身只用标准库。它运行在专用的虚拟环境里（第 6.6 节）。版本下限 3.10，与 `environment.ts` 一致。
- **图片大小**：Forge 协议库默认单条工具消息上限是 1 MiB，图片必须在这个范围内。
- **打包**：发布脚本只复制 `lib/` 和 `bin/`（`scripts/prepare-publish.mjs`）；`packages/core/package.json` 的 `files` 目前只有 `.js` 和 `.d.ts`。
- **测试**：`node --test tests/*.test.mjs`，针对构建后的 `lib/`，用本地 HTTP 服务假扮 Gateway；DSH 的模块用 `scripts/support/` 下的桩替代。
- **语言**：工具描述和注入模型的提示词用英文，与现有工具一致。`README.md` 与 `README_zh.md`、`docs/usage.md` 与 `docs/usage_en.md` 要同步修改。
- **main 分支**：不留调试信息、过程叙述和为测试开的口子。

## 5. 方案比较

**A. 自写 Python 内核，工具调用回到插件的 `toolCall`（采用）**

- 符合“能力只在核心层”的约定。与 `forge_tool_call` 走同一条调用路径，写同一份事件日志。
- `toolCall` 本来就按 skill 名字找 Gateway，多个 skill 天然支持。
- 内核只用标准库，不需要安装任何包。CI 自带的 `python3` 就能跑真内核。
- 代价：等待动作结束的过程现在不能取消；事件流用不了时不等到终态就返回；对查询也不判断成败。这三件事要在核心层补上。判定规则照 Forge 官方客户端的写法（第 6.4 节）。

**B. 自写 Python 内核，内核里用 Forge 的 Python 客户端直连 Gateway**

`forge-tool` 2.1 起带一个 `GatewayLoopbackClient`，源码注释说明是给“代码即策略”的沙箱用的。

- 取消和错误语义现成。
- 仓库里会出现第二套 Gateway 客户端，两套对同一次调用的判定可能不一致。
- 需要 Python 3.11 以上，以及一个装了 `forge-tool` 的环境；安装、镜像、CI 都要管。
- 调用不进插件的事件日志。对 Forge 1 的 skill 没有验证过。

**C. 用 DSH 自带的 PTC，把 Forge 工具注册进一个具名的程序工具**

- 持久状态、沙箱、审批都由宿主提供。
- 代码是 TypeScript，不是 Python。
- 具名程序工具的接口从 DSH 0.2.3-alpha.3 才有，基线 0.2.2 没有。

**谁定的**：不用 C、要自己写 Python 工具，是用户定的。A 和 B 之间，是我读完整个仓库后建议 A；用户看过分层说明后让我继续。

## 6. 设计

### 6.1 模型看到的工具

名称：`forge_code`。

| 参数 | 类型 | 说明 |
|---|---|---|
| `code` | string，必填 | 要执行的 Python 源码。只想重置时可以传空字符串。 |
| `reset` | boolean | 为 true 时先重启这个对话的会话（变量全部清空），再执行 `code`。不影响别的对话。 |
| `timeout_ms` | integer | 这段代码最多运行多久。默认 300000，不设上限。到时按“中断”处理（第 6.4 节）。 |

返回给模型的内容：

- **文字**。依次是：上一段代码结束之后、这段开始之前写出的内容（后台线程、子进程），单独标出；代码打印的内容；最后一行是表达式且值不是 `None` 时，它的 `repr`；出错时，只含这段代码自身行号的回溯和异常信息；提示行，说明是否被停止、会话是否结束或重启过；代码没正常跑完或者有调用没成功时，这次的调用记录（第 6.4 节）；最后列出附了哪些图片。
- **图片**。代码用 `show()` 交出来的那些，见第 6.5 节。

代码抛异常不等于工具失败。代码出错时工具照常返回，结果里 `ok` 为 false 并带回溯。这样已经 `show()` 过的图片照样交给模型，也与现有 `forge_*` 工具“失败也返回 `{ ok: false, code, message }`”的做法一致。

工具的结构化返回值里不放 base64。

用户点停止时，DSH 会把工具结果整个换成一句 `Error: tool call aborted`。`forge_code` 用 `finalizeContent` 把上面这些内容换回去，中止标记保留，模型能看到停在哪、动作停没停住。

界面：`presentCall` 返回 `{ card: 'generic', kind: 'execute', rawInput: code }`，让 DSH 的界面能显示这段代码。

下面是一次调用的样子。skill 名和工具名只是示意，实际由 skill 决定。

```python
arm = forge.skill("dual-arm")
view = arm.camera.look(camera="top")
show(view["image"])
target = arm.perception.locate(prompt="乐事薯片")
r = arm.manipulation.pick(target=target["id"])
if r["held"]:
    arm.manipulation.place(xyz=[0.30, 0.10, 0.02])
```

假设 `pick` 没抓住，模型收到的文字是：

```
Traceback (cell 4):
  line 5: r = arm.manipulation.pick(target=target["id"])
ToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (dual-arm manipulation.pick)
[calls]
1. dual-arm camera.look succeeded 85 ms args {"camera":"top"}
2. dual-arm perception.locate succeeded 410 ms args {"prompt":"乐事薯片"}
3. dual-arm manipulation.pick failed 2310 ms invocation inv-7 args {"target":"obj-1"}
   error GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable]
[images] 1: dual-arm camera.look image
```

同时收到 `show()` 过的那张图片。`place` 没有执行。如果代码用 `try`/`except` 接住了这个 `ToolError` 并正常结束，回溯不会出现，调用记录照样附上。

### 6.2 会话里有什么

预先放好的名字：

- `forge`：入口对象。
- `show(x)`：把一张图片交给模型（第 6.5 节）。
- `Image`：工具返回的图片在代码里的样子（第 6.5 节）。
- `ToolError`、`OutcomeUnknown`、`ToolStopped`：异常类型（第 6.4 节）。用户停止和超时用 Python 自带的 `KeyboardInterrupt`。
- `help(x)`：对工具打印说明和参数，不进入交互模式。

不预先导入任何第三方库。

```python
forge.skills()                  # 正在运行的 skill 的名字
arm = forge.skill("dual-arm")   # 取一个 skill 的句柄；没在运行就报错
print(arm)                      # 列出它的工具：名字、参数、类别、一句说明
help(arm.motion.move_pose)      # 一个工具的完整说明和参数表

r = arm.motion.move_pose(arm="left", xyz=[0.3, 0.1, 0.2])   # 工具 id 就是属性路径
r = arm.call("motion.move_pose", arm="left", xyz=[0.3, 0.1, 0.2])   # 等价的写法

left = arm.start("motion.move_pose", arm="left", xyz=[0.3, 0.2, 0.2])     # 发出后立刻返回
right = arm.start("motion.move_pose", arm="right", xyz=[0.3, -0.2, 0.2])
left.wait(); right.wait()       # 两个动作同时执行；等结果，失败照样抛 ToolError
```

- 工具的名字和参数说明来自该 skill 的 Gateway `GET /tools`（`tool_id`、`semantics`、`description`、`input_schema`）。不手写，不存文件。每次 `forge.skill()` 都重新取，所以后来才启动的 skill、重启后变了的工具都能看到。
- 调用返回工具结果里的 `outputs`，是普通的 `dict`。其中的图片是 `Image` 对象。
- 参数按关键字传，组成工具的 `arguments` 对象。键名不是合法的 Python 名字时，传一个字典作为唯一的位置参数。参数里可以有 `Image` 对象。
- 工具 id 的每一段都是合法的 Python 名字时可以用属性路径，否则用 `arm.call("<tool_id>", ...)`。
- skill 在 `forge.skill()` 之后重启过，旧句柄上的调用会报错（`FORGE_CODE_STALE_HANDLE`），提示重新 `forge.skill()`：重启后工具清单可能变了。
- 句柄上没有的工具 id 由核心层拒绝（`FORGE_CODE_UNKNOWN_TOOL`），不发给 Gateway，照样记进调用记录。
- 普通调用会一直等到工具结束。要同时做几件事，用 `start` 发出调用：它不等结果，立刻返回一个调用句柄（`Call`）。句柄有：
  - `wait(timeout=None)`：等结果，失败照样抛异常；等到 `timeout` 秒还没结束就抛 `TimeoutError`，调用继续；
  - `cancel()`：请求取消，Gateway 不支持取消时改为停止，最多等 5 秒，返回最后的状态；
  - `done()`：结束了没有；
  - `invocation_id`：动作和会话才有。
- 三种工具（查询、动作、会话）都能 `start`。动作和会话被 Gateway 拒绝受理时，在 `start` 就抛 `ToolError`；查询只有一次答复，`start` 立刻返回，被拒绝时在 `wait()` 抛。
- 调用句柄是普通变量，下一次调用 `forge_code` 时还在，可以接着等或取消。
- 多个线程同时调用工具时仍然一个接一个地进行。要同时做事，用 `start`，不需要线程。

`print(arm)` 的输出是模型了解接口的主要途径：每个工具一行，必填参数在前，标明 query、action 或 session，带说明的第一句。参数类型能读懂 `anyOf`（去掉 `null`）、`$ref` 和默认值，有默认值的写成 `speed: float = 0.1`。对中间一级（比如 `arm.motion`）用 `print` 或 `help`，列出它下面的工具。下划线开头的属性不当成工具。

### 6.3 一次执行的过程

1. DSH 调用 `forge_code`，壳取 `exec.agent.id`（这个对话的 session id），调用 `ForgeOperations.codeRun(session, code, { reset, timeoutMs, signal })`。
2. 核心层找到这个对话的内核进程，没有就启动一个。同一个对话的代码排队，一次跑一段；不同对话互不等待。
3. 内核在持久的命名空间里执行。代码每调用一个工具，内核就向核心层发一个请求并等待答复；用 `start` 时只等核心层确认发出，不等结果。
4. 核心层收到请求后先用 `toolCall(skill, toolId, args, { wait: false })` 发出调用；动作和会话再用 `invocationWait` 等到终态。然后判定成败（第 6.4 节），记进调用记录，答复内核。
5. 内核收到答复：成功就把 `outputs` 交给代码，其中的图片换成 `Image` 对象（第 6.5 节）；失败就在代码里抛出异常。
6. 代码结束（正常、异常或被中断）后，内核把打印的内容、末行表达式的值、错误信息发回。核心层连同代码 `show()` 过的图片和调用记录一起返回给壳。
7. 壳把图片存入 DSH 的附件库，由 `render` 返回一个文字块，后面每张图一个图片块。用户点了停止时，由 `finalizeContent` 把同样的内容换回 DSH 的中止结果里。

内核向核心层发的请求有这几种：调用工具并等结果、发出调用不等结果、等一个发出的调用、取消它、查它结束没有、列出某个 skill 的工具、列出正在运行的 skill。另外，内核会把要给模型看的图片交给核心层。

### 6.4 失败与中断

#### 异常类型

| 异常 | 父类 | 什么时候抛 |
|---|---|---|
| `ToolError` | `Exception` | 工具明确失败，或 Gateway 拒绝、报错。带 `.code`、`.message`、`.retryable`、`.details`、`.skill`、`.tool`、`.invocation_id` |
| `OutcomeUnknown` | `ToolError` | 动作的结果无法确认。`.retryable` 固定为 `False` |
| `ToolStopped` | `ToolError` | 动作没做完就停了：skill 的节点自己停的（急停、节点内部超时）、Gateway 停的、插件以外有人直接让 Gateway 取消的；也包括代码 `cancel()` 过或点停止时被取消的 `start` 调用，之后再 `wait()` 抛的就是它 |
| `KeyboardInterrupt` | Python 自带 | 用户点了停止，或到了 `timeout_ms` |

三种工具异常都是普通异常，`except Exception` 和 `except ToolError` 都能接住。层次照官方 `forge-tool` 客户端：它的 `GatewayOutcomeUnknown`、`GatewayStopped` 也是普通异常，结果未知不可重试。接住以后怎么办由模型决定，插件不拦后续调用，也不限制 `finally`。

用户停止和超时用 `KeyboardInterrupt`，跟按 Ctrl-C 一样：`except Exception` 接不住，写 `except KeyboardInterrupt` 才接得住。Python 让它不属于 `Exception`，就是为了不被大范围的 `except` 顺手吞掉；否则停止被吞掉，代码接着跑，直到 5 秒后整个会话被杀。

#### 判定规则

现有的 `toolCall` 把 Gateway 的原始返回交给模型自己读，对查询不判断成败。内核需要一个明确的结论，所以核心层新增一个函数，把 `toolCall` 的返回判定为四种之一：成功、失败、已停止、未知。规则照 Forge 2 官方客户端（`forge-tool` 的 `loopback_client.py`）：

查询（同步返回）：

- 顶层 `ok` 为 false，或 `data.response.outcome` 不是 `completed`，或 `data.response.result.status` 不是 `succeeded`：**失败**。错误信息取自对应的 `error`（`code`、`message`、`retryable`、`details`）。官方客户端对查询也是这样判的。
- 否则**成功**，返回 `data.response.result.outputs`。
- 连接失败或超时：**失败**，标为可重试。

动作和会话（先返回 202 和 invocation id，再等终态）：

- 发出请求时连接失败、超时或返回 5xx，或者请求被接受但没有返回 invocation id：**未知**。返回 4xx：**失败**。回执里只要有 invocation id，不管 HTTP 状态码是不是 202，都跟踪到终态。普通调用和 `start` 用同一套判定。
- Gateway 在派发之前就拒绝的，判**失败**，不管状态码是多少。判断依据是错误码为 `FORGE_TOOL_GATEWAY_BUSY`、`FORGE_TOOL_ACTION_ADMISSION_REJECTED`、`FORGE_TOOL_ENDPOINT_UNKNOWN`、`FORGE_TOOL_OPERATION_NOT_FOUND`、`FORGE_TOOL_ENDPOINT_UNAVAILABLE` 之一。Gateway 1.1.2 起，忙或拒绝受理时回 503 并带这些错误码，这时调用一定没有发下去。能不能重试照 Gateway 给的 `retryable`。PAOS core 也是这样处理的。
- 终态的 `phase` 为 `unknown`：**未知**。为 `cancelled` 或 `stopped`：**已停止**。
- 取到结果后，`result.status` 为 `succeeded`：**成功**，返回 `outputs`。为 `failed`：**失败**，错误取自 `result.error`。为 `cancelled` 或 `stopped`：**已停止**。其它情况或取不到结果：**未知**。
- 任何一处的错误码含 `OUTCOME_UNKNOWN`：**未知**。这一条最先检查，Gateway 用 4xx 回的错误也一样。

“成功”只认 Forge 2 的 `succeeded`。`completed` 是执行阶段（`phase`）和 `outcome` 的取值，不是结果状态。

Gateway 用非 2xx 回答时，响应里的 `error` 对象（`code`、`message`、`retryable`、`details`）原样保留，用于判定和报给模型。插件现有的 HTTP 客户端只留了一句文字，要补。

对应关系：失败抛 `ToolError`，未知抛 `OutcomeUnknown`，已停止抛 `ToolStopped`。skill 没有健康的 runtime 等插件自身的错误（`FORGE_*`）也抛 `ToolError`，`.code` 就是那个错误码。

除了图片的处理（第 6.5 节），`forge_tool_call` 的行为不变。

#### 等动作结束

`forge_code` 发出的查询不设插件自己的 HTTP 时限，请求里也不写 `timeout_ms`。查询能跑多久由 Gateway 自己的 `invoke_timeout_ms` 决定；这段代码的时限到了或用户点了停止，会中止请求。动作和会话的发出请求本身很短，不可中止，仍用插件的 HTTP 时限（`gateway.callTimeoutMs`）；超时没拿到 invocation id 时判未知。接口地址用 `forge.skill()` 时拿到的工具清单，不再每次调用前查一遍。`forge_tool_call` 不变，它的 HTTP 时限仍是插件配置 `gateway.callTimeoutMs`（默认 15 秒）。

动作和会话发出之后，核心层一直等到它进入终态，平时靠 Gateway 的事件流。事件流阶段只要还没等到终态就要结束，不管原因是什么（Gateway 没有事件接口、返回的不是事件流、报错、断线重连的次数用完），都改为每 200 ms 读一次状态，直到终态、这段代码的时限或中止。读状态出错时接着读，只有 404（这个调用已经不存在）才停；限流（429）等错误不会让插件丢掉还在执行的动作。不这样的话，动作还在执行就会被判成“未知”，之后也取消不了。请求过取消之后，再读状态失败也不抛错，结果里保留“请求过取消”。看到终态之后读最终状态和结果时收到停止，这两次读取也在 5 秒内结束，读不到的结果判未知；动作已经结束，不再请求取消。

这个轮询只对 `forge_code` 打开。`forge_tool_call` 和 `forge_invocation_wait` 的行为不变：事件流用不了时返回一次快照，由模型自己再查。

#### 调用记录

核心层为每段代码记下它发起的每一次工具调用。记录不经过 Python，代码改不了：

- 顺序、skill、工具、参数、耗时；
- 结果：成功、失败、已停止、未知；用 `start` 发出、这段代码结束时还没结束的，记“还在执行”；
- 没成功时的完整错误：`code`、`message`、`retryable`、`details`；
- invocation id；
- 因为用户停止或超时而请求过取消的，标明这一点，结果就是取消之后的实际状态。

参数和错误详情里的图片只写一行摘要，不放 base64。

用 `start` 发出的调用，记在发出它的那一段代码的记录里；那段代码结束时它还没结束，就先记“还在执行”和 invocation id。它在后面某一段代码执行期间结束（被等到、被取消，或停止时被取消），那一段的记录里再记一次最终结果。

代码没正常跑完，或者被停止过，或者有调用没成功、还在执行、被请求过取消，就把记录附在返回给模型的文字里，格式见第 6.1 节的例子。代码自己接住的失败也照样列出，模型因此总能知道哪些动作已经做了、哪些失败了，修好代码后不必从头重做。全部成功、代码正常结束时不附，免得和代码自己打印的内容重复。

#### 内核只看协议层

判定只看 Gateway 返回的协议层字段：`outcome`、`phase`、`result.status`、`error`。工具写在 `outputs` 里的状态字段，内核不解读，原样交给代码，由代码自己判断。

这一点对现成的官方节点有实际影响。仓库里的验收记录显示，官方运动节点会在 `outputs` 里放 `status` 和 `error_code`，夹爪节点放 `reached_goal`（`docs/M1-M3-acceptance.md`、`docs/performance.md`、`development.ts` 里的验收说明）。这类结果在协议层算成功，不会抛异常。

所以给 skill 作者的约定是：想让失败中断代码，就在协议层报失败，也就是返回带 `code` 和 `retryable` 的 `ToolError`。这一条写进 `docs/skill-development.md` 和内置指南。

#### 会话

普通调用对会话（session）和动作一样，一直等到它进入终态。

Forge 的会话可以是不会自己结束的，比如一直运行的策略，只能靠 `stop` 结束。这样的会话要用 `start` 发出，让它在后台跑，代码接着做别的，需要时用句柄的 `cancel()` 停掉。用普通调用的话，会一直等到这段代码的时限，然后被请求停止。

#### 中断

用户点停止（DSH 中止 `exec.signal`）和 `timeout_ms` 到时走同一条路，尽力而为：

1. 这个对话还在执行的调用全部请求取消（`POST /invocations/{id}/cancel`；Gateway 答复不支持取消时改用 `/stop`），每个最多等 5 秒。正在等的那一个算在内，之前用 `start` 发出、还在后台执行的也算在内。确认停下记“已停止”，没等到记“未知”，都写进调用记录。
2. 代码里抛 `KeyboardInterrupt`。
   - 正在等工具的，等第 1 步有了结果再抛。不管那个调用最后是停下、做完还是失败，抛的都是 `KeyboardInterrupt`，实际结果看调用记录。
   - 没在等工具的，用 `SIGINT` 打断。
   - 等工具的是子线程时，同时打断主线程。
3. 之后代码自己再发的调用，比如 `finally` 里的，照常发出，不拦（用户定）。为了分清楚，内核给收到停止之后才发的调用加标记。没有标记、却在停止之后才到核心层的调用，是停止之前发出、内核已经放弃等待的，不再发给 Gateway。
4. 从抛出 `KeyboardInterrupt` 起 5 秒内这段代码还没结束，就杀掉进程，这期间代码再发的调用不会延长这 5 秒。下一次调用会启动新的进程，结果里说明之前的变量没有了。
5. 进程被杀或意外退出时，还在执行的调用同样按第 1 步请求取消。
6. 对话结束时，这个对话还在执行的调用按第 1 步请求取消，包括正在等的普通调用和关闭时才拿到 invocation id 的调用；没人看结果，没确认停下的写进插件的事件日志，带 invocation id。`reset` 和普通代码一样排队，轮到它时这个对话没有正在执行的代码，它取消的是之前用 `start` 发出、还在后台执行的调用，写进那一次调用的调用记录。
7. 还是停不下来的，用现有的手段停掉整个 skill：DSH 里的 `forge_runtime_stop`（`force: true`），或命令行 `forge stop <skill> --force`。按插件现有的规则，agent 要有用户的明确指示才能停 skill。
8. 插件不自动重发任何动作，接下来怎么办由模型决定。

内核往管道写消息的过程中收到停止时，等这条消息写完再抛 `KeyboardInterrupt`，管道里不会留下半条消息。

为此 `invocationWait` 增加一个中止信号的选项，`ForgeToolClient` 的等待过程在收到信号时执行第 1 步。发出调用这一步不可中止，它本身很短。`ForgeToolClient` 里已经有 `cancel()` 和 `stopSession()`。

等待动作终态的时限以这段代码的总时限为准，不使用默认的 120 秒。

用户点停止时，DSH 先等 `forge_code` 返回，再把结果换成一句 `Error: tool call aborted`。`forge_code` 用 `finalizeContent` 把文字结果、调用记录和图片换回去，中止标记保留。DSH 的停止按钮停的是整轮对话，没有只停某一个工具调用的按钮。

### 6.5 图片

模型拿到的永远是真正的图片，不是 base64 文字。图片要走两段路，两段用的办法不同：

| 这一段 | 怎么带图片 |
|---|---|
| skill 的工具 → Gateway → 插件 | 工具结果是 JSON，图片以 base64 放在 JSON 的一个字段里。这只是传输用的写法，模型看不到。 |
| 插件 → DSH → 模型 | 插件把图片的字节存进 DSH 的附件库，返回一个指向附件的图片内容块。模型收到的是图片。 |

第二段是 DSH 里工具返回图片的标准做法。DSH 自己的 `read_image` 工具和官方 MCP 客户端都是这样做的：取得图片字节，调用附件库的 `saveImage` 或 `saveImages`，在结果内容里放 `{ type: 'image', attachment: <引用> }`。

#### 工具返回的图片

给 skill 作者的约定：工具结果的 `outputs` 里，任何位置出现下面这种形状的对象，就是一张图片。

```json
{ "type": "image", "content_type": "image/jpeg", "data": "<base64>" }
```

- `content_type` 是 `image/jpeg`、`image/png`、`image/webp`、`image/gif` 之一。这是 DSH 附件库接受的四种。
- 这个形状取自 Gateway 图像消息（`/ws/images`）里一张图的写法，去掉了与流有关的字段。MCP 工具带图片也是同样的办法。
- 受单条工具消息 1 MiB 的上限约束，缩放和压缩由 skill 负责。

Forge 目前没有“工具结果里的图片”的约定，插件收录的官方节点里也没有返回图片的工具，所以这是新定的。测试用的 skill `forge-image-probe` 已经按这个约定返回图片（工具 `text_image.render`）。

到了代码里：

- 内核按上面的约定把工具结果里的图片对象换成 `Image`，发调用时再换回去。收和发都在 `kernel.py` 里，是 `forge_code` 这条路上唯一判断“这是不是图片”的地方。两张内容相同的图各算一张。
- 代码拿到的 `outputs` 里，图片的位置是一个 `Image` 对象，有 `.content_type` 和 `.data`（原始字节）。它是普通的值，可以存进变量、传来传去、拿字节继续处理。
- 工具放在同一个图片对象里的其它字段（相机名、时间戳等）在 `.meta` 里。把这个 `Image` 传给别的工具时，这些字段一并带回。
- 代码也可以自己构造：`Image("image/png", data)`。
- 打印出来只有一行摘要，并标明有没有给模型看过，例如 `Image(image/jpeg, 48213 bytes, not shown)`。base64 不会出现在打印的文字里。
- 工具返回的图片不会自动交给模型。
- 失败结果的 `error.details` 里的图片同样变成 `Image` 对象。

#### 把图片交给模型：`show()`

图片只有一条路回到模型：代码调用 `show(x, caption=None)`。`x` 可以是：

- 一个 `Image` 对象；
- 工具的返回值（字典或列表），里面的图片按顺序全部交出去；
- 图片文件的路径；
- PNG、JPEG、WebP、GIF 的原始字节；
- numpy 数组、PIL 图像、matplotlib 图。这三种由虚拟环境里已经装好的库负责编码。内核自己不带图像库，缺库时报错并说明要装什么。浮点和布尔数组先转成 8 位整数：布尔值的真为 255；浮点值都在 0 到 1 之间时乘 255，否则按最小值和最大值缩放到 0 到 255；NaN 和无穷当 0。深度图和点云渲染出来的图都是浮点数组，Pillow 不能直接编码。

规则：

- 没有 `show()` 过的图片不返回给模型。代码拿图片去喂别的工具、在循环里拍很多张做处理，都不会进模型的上下文。
- 最后一行表达式只回显文字。值里有图片也不显示。
- 按 `show()` 调用的先后顺序排在同一个结果里，不限制数量。
- 每张图有一个名字：有说明文字的用说明文字；否则工具返回的用“工具 id 加字段路径”。DSH 会在图片旁边把名字显示给模型。文字结果里也按顺序列出这些名字。
- 代码出错或被中断时，已经 `show()` 过的图片照样返回。用户点停止时经 `finalizeContent` 返回，这一点要在真的 DSH 里试过。
- 调用记录（第 6.4 节）里，参数和错误详情中的图片只写一行摘要。

点云这类大数据进不了工具结果（上限 1 MiB）。做法是让 skill 的工具把数据写成文件、返回路径，代码在内核里直接读这个文件，处理成图片后 `show()`。内核和 skill 的节点在同一台机器上运行时读得到。

#### 把图片传给别的工具

两种办法：

- **直接传**。把 `Image` 对象当参数传给另一个工具，可以嵌在字典或列表里。内核发出调用时把它还原成上面约定的 JSON 形状。工具收图片和返回图片用同一种写法。同样受 1 MiB 的限制。
- **传引用**。第一个工具除了图片再返回一个编号，第二个工具收这个编号。这是 skill 自己的设计，内核不参与，代码里传的只是一个字符串。Forge 的架构文档建议工具之间这样传大数据。

#### 壳一侧怎么交给 DSH

与 `forge_tool_call` 的做法相同，复用 `packages/skill/src/images.ts`：

1. `execute` 调用附件库的 `saveImages` 把 `show()` 过的图片存进去，把返回的附件信息放进结果。
2. `render` 输出一个文字块，后面每张图一个图片块。

这也是 DSH 自带的 `read_image` 的写法。

- 图片的大小、尺寸、数量由 DSH 附件库自己的限制把关，插件不另设。
- 模型不支持图片时，DSH 在发请求时自己把图片换成一行文字，工具不用检查。
- 没有附件库或者附件库拒收时，结果照常返回，加一行说明原因，不报错。

#### 现有的工具

现有工具里只有 `forge_tool_call` 改成返回真正的图片，这是用户定的。它已经另行实现，设计见 `docs/forge-tool-images-design.md`。`forge_invocation_wait`、`forge_invocation_read` 和按工具注册的 typed 工具不改。

`forge_code` 复用它在 DSH 壳里加入的存图代码（`packages/skill/src/images.ts`）。

### 6.6 内核进程和它的虚拟环境

#### 进程

- 每个 DSH 对话一个 Python 进程，用 `exec.agent.id`（session id）区分。这个对话第一次调用 `forge_code` 时启动；对话结束（DSH 发出 `agent/disposed`）或插件卸载时结束，正在执行的代码按中断处理。与任何 skill 的启停无关。
- `reset: true`：和普通代码一样排在这个对话之前的代码后面。轮到它时先请求取消用 `start` 发出、还在执行的调用（第 6.4 节），再结束它的进程、启动新的，不影响别的对话。
- 进程意外退出，或者中断后没有按时结束而被杀掉：下一次调用自动启动新的，并在结果里说明之前的变量没有了。
- 核心层关闭与内核之间的管道时，内核自行退出，不留孤儿进程。
- 同一个对话的代码按到达的顺序一段一段执行；不同对话的进程各跑各的，互不等待。没有 session id 的调用（不是从对话里发起的）共用一个进程。
- 不同对话可能同时向同一台机器人发动作，这跟两个对话同时用 `forge_tool_call` 一样。插件不在对话之间仲裁，冲突由 Gateway 和 skill 的节点处理：官方节点库默认同一个工具同一时间只执行一个，多出来的调用直接被拒绝（`FORGE_ENDPOINT_CAPACITY`，可重试）。
- 与核心层的通信走专用的管道（fd 3、fd 4），不占用标准输出。
- 输出也走管道：进程的标准输出和标准错误合成一根真正的管道，由一个单独的转发进程（`cat`）转给核心层，核心层边收边存，每段代码前后各写一行只有本进程知道的标记来分段。Node 给子进程的 `'pipe'` 其实是 socket，子进程重新打开 `/dev/stdout` 会失败，所以内核要自己建管道；转发放在单独的进程里，内核崩溃时还没转走的内容由它转完。内核用 `python -u` 运行，没换行的半行也不会留在缓冲里。这样做有三个好处：
  - 代码打印的、子进程和底层库直接写的内容都能收到，顺序不乱；
  - 进程崩溃时，崩溃前的输出还在；
  - 有程序往 `/dev/stdout` 写，也不会清掉前面的内容。改用普通文件存输出就会被清掉，在本机复现过。
- 核心层给连接内核的每根管道都挂上错误处理。内核进程死掉时，正在读写的管道会报错，不处理的话会让整个 DSH 进程崩溃，在本机复现过。
- 工作目录：`<forge home>/runtime/code/<session id>/`，每个对话一个。代码可以 `import` 自己写在这里的模块。
- 代码以 `__main__` 的身份运行，`if __name__ == "__main__":` 里的内容会执行。
- 环境变量继承插件进程的。代理、PyPI 镜像、GPU 相关的设置都靠它，模型装包和用库时才不会出莫名其妙的错。
- 打印的内容不截断。

#### 虚拟环境

- 位置：`<forge home>/support/code-venv`，所有对话共用，与插件已有的 `dora-venv`、`dora1-venv` 并排。内核用它里面的解释器运行。
- 第一次调用 `forge_code` 时如果它不存在，就自动创建。创建方式复用 `bootstrap.ts` 里已有的探测逻辑：有 uv 时用 uv 建 Python 3.12 的环境（3.12 是 `bootstrap.ts` 现有的默认值），否则用 `$DSH_FORGE_PYTHON` 或系统的 `python3`。uv 建不出来时（比如机器上没有 Python 3.12，又下载不了），改用 `$DSH_FORGE_PYTHON` 或系统 `python3` 的 `venv` 模块。几个对话同时第一次使用时只建一次。
- 创建时保证环境里有 pip。用 uv 创建要加 `--seed`，否则环境里没有 pip。
- 环境是空的，不预装任何库。
- 模型自己装包：在代码里调用当前解释器的 pip，例如 `subprocess.run([sys.executable, "-m", "pip", "install", "open3d"])`。也可以在 bash 里对这个环境用 pip 或 `uv pip`。装完可以直接 `import`，不需要重置。
- pip 使用这台机器自己的配置和环境变量（镜像、代理），插件不另设。
- `reset` 只重启进程，装过的包保留。
- 建不出环境时（既没有 uv，系统 Python 也没有 venv 模块），`forge_code` 返回 `FORGE_CODE_ENV_MISSING` 和处理办法，不影响其它工具。

### 6.7 代码放在哪

| 层 | 文件 | 内容 |
|---|---|---|
| 核心层 | `packages/core/src/kernel.py` | 内核：持久命名空间、执行、输出分段、`forge` 对象、调用句柄、`show`、`Image`、异常类型 |
| | `packages/core/src/kernel.ts` | 内核进程的启动、重启、中断、结束，与内核的通信，收集输出，排队 |
| | `packages/core/src/tool-outcome.ts` | 把 `toolCall` 的返回判定为成功、失败、已停止、未知 |
| | `packages/core/src/bootstrap.ts` | 创建内核的虚拟环境，复用现有的 uv / Python 探测 |
| | `packages/core/src/tool-client.ts`、`operations.ts` | 请求失败时保留 Gateway 的错误对象；发出调用时可以带上已知的工具信息、不设客户端时限；`invocationWait` 接受中止信号，中止时取消并确认；事件流用不了时可以改为轮询；新增 `codeRun()`，按对话管理内核和 `start` 发出的调用、记调用记录；提供结束内核的方法 |
| DSH 壳 | `packages/skill/src/code.ts` | `forge_code` 的定义：参数、描述、结果渲染、`finalizeContent`；对话结束时结束它的内核 |
| | `packages/skill/src/images.ts` | 已有，复用：存入附件库 |
| | `packages/skill/src/tools.ts`、`index.ts` | 注册工具；监听对话结束；插件卸载时结束所有内核 |
| | `packages/skill/src/usage.ts`、`development.ts` | 提示词和内置指南 |
| 类型 | `types/shims.d.ts` | 补宿主接口的声明 |
| 打包 | `packages/core/package.json`、构建步骤、`scripts/verify-release.mjs` | 把 `kernel.py` 带进 `lib/` 和发布包，并在发布校验里检查它存在 |

`kernel.ts` 不直接依赖 `ForgeOperations`，也不关心解释器从哪来。它接受解释器的路径和一个“收到请求怎么处理”的回调。这样测试可以用系统的 `python3` 和假的回调驱动真的内核，不需要 Gateway，也不需要虚拟环境。

### 6.8 提示词与文档

- **工具描述**（英文）。要点：
  - 每个对话一个持久的 Python 会话；
  - 能调用的是正在运行的 skill 的 Gateway 工具，与 `forge_tool_call` 相同；先用 `forge_runtime_start` 启动 skill；
  - `forge.skills()`、`forge.skill(name)`、`print(句柄)`、`help(工具)` 的用法；
  - 普通调用等到工具结束；`arm.start(...)` 发出后立刻返回句柄，可以同时发几个，再用 `wait()` 等、`cancel()` 取消；
  - 工具报错抛 `ToolError`，结果未知的 `OutcomeUnknown`、被别人停掉的 `ToolStopped` 是它的子类，都可以 `try`/`except`；用户停止和超时抛 `KeyboardInterrupt`；出过问题时结果里附调用记录；
  - 工具的 `outputs` 原样返回，其中的状态字段要自己检查；
  - 图片只有 `show(x)` 过才会给模型看，工具返回的和代码自己生成的都一样；最后一行表达式只回显文字；
  - 会话运行在自己的虚拟环境里，可以用 pip 安装库；
  - `reset` 会清空变量；可能让真机运动。
- **`usage.ts`**。在“按意图选工具”的表里加一行。说明一个任务要连续多次调用工具、要根据结果分支时用 `forge_code`，单次调用用 `forge_tool_call`。
- **`RUNTIME_RULES_SECTION`**。现有规则是“失败的 forge 调用本轮即终止，不许调整参数重试”。有这条规则在，模型遇到一次失败就会停下报告，不会在下一次 `forge_code` 里换办法再试。所以把这两条限定为 `forge_code` 以外的调用，再为 `forge_code` 写清楚：
  - 工具报错（`ToolError`）：怎么办由模型自己决定，可以改参数、换办法，在下一次 `forge_code` 里再试。
  - 模型自己代码的错误：不算 forge 调用失败，改了继续。
  - 动作结果未知（`OutcomeUnknown`）：先用只读的工具查清状态，再决定下一步。这是给模型的提示，插件不拦。
  - 用户停止或超时（`KeyboardInterrupt`）：报告停在哪、动作停没停住。
  - 不变的部分：不许用启停 skill、杀进程、改配置和端口的办法“修复”故障。
- **`docs/usage.md`、`docs/usage_en.md`、两个 README**：工具说明和示例。
- **`docs/security.md`**：新增一节，说明 `forge_code` 会在宿主上以当前用户的权限执行模型写的 Python，可以安装第三方库，没有沙箱。
- **`docs/skill-development.md` 和 `development.ts` 里的内置指南**：图片约定，工具收图片参数时用同一种形状；想让失败中断代码就在协议层报失败；大数据用文件路径传。

### 6.9 测试

- **内核**（系统的 `python3`，假的请求回调）：变量跨调用保留；打印内容和末行表达式；语法错误；异常回溯只含代码自身的行号；工具成功返回 `outputs`；工具失败抛 `ToolError` 且后面的代码不执行；三种工具异常都能被 `except Exception` 接住；用户停止和超时抛 `KeyboardInterrupt`；停止后代码里再发的调用照常发出，停止之后才到、没有标记的调用不发出；子线程等工具时点停止，主线程也停下；`reset` 清空变量；中断死循环；中断正在等待的工具调用；内核不响应时被杀掉并在下次调用时重启；进程崩溃时崩溃前的输出还在；写 `/dev/stdout` 不会清掉前面的输出；内核死掉时插件不崩；参数显示能读懂 `anyOf`、`$ref` 和默认值；中间一级能列出下面的工具。
- **`start`**（真内核加假 Gateway）：两个动作同时执行；拒绝在 `start` 时抛、失败在 `wait` 时抛；`cancel()` 能停下动作和会话；句柄留到下一次调用；停止、`reset`、对话结束时取消还在执行的调用；查询也能 `start`。
- **判定规则**（假 Gateway）：查询和动作的每一种结果形状，对应第 6.4 节的每一条。`outputs` 里带 `error_code` 而协议层成功的结果原样返回，不抛异常。`completed` 不算成功；非 2xx 响应里的错误对象保留；`OUTCOME_UNKNOWN` 最先判；Gateway 派发前拒绝的 5 个错误码判失败。
- **取消和等待**（假 Gateway）：收到中止信号后发出取消请求；确认停下；没有确认时报未知；Gateway 不支持取消时改用停止；没有事件流或事件流报错时轮询到终态；取消后读状态失败仍记“请求过取消”；`forge_code` 发的调用不设客户端时限、不写 `timeout_ms`、不重复查工具清单。
- **调用记录**：每次调用的结果都在；代码接住的失败也在；参数里的图片只有摘要。
- **按对话分**：两个对话的变量、`reset` 互不影响，也不互相等待；对话结束时它的进程被结束。
- **Forge 版本**：取 Forge 1 skill 的句柄得到明确的报错。
- **工具返回的图片**：嵌套在任意位置的图片；多张；代码里拿到的是 `Image` 对象；不 `show()` 就不返回给模型。
- **`show()`**：`Image` 对象、含图片的工具返回值、文件路径、原始字节；不认识的类型报错；按调用的先后顺序排列；最后一行的值是图片时只回显文字；浮点和布尔数组（要 numpy 和 Pillow，本机和 CI 的 `python3` 都没有 numpy，这条测试会被跳过）。
- **图片当参数**：`Image` 对象传给工具时被还原成约定的 JSON，嵌在字典和列表里的也一样。
- **虚拟环境**：不存在时创建，已存在时复用，同时首次使用只建一次，uv 建不出来时改用 `python3 -m venv`，都建不出来时返回明确的错误。用可注入的命令执行器，与现有 `bootstrap` 的测试做法一致。
- **DSH 壳**（用桩）：有图片时 `render` 返回文字块加图片块；没有附件库或附件库拒收时结果照常返回，并说明原因；DSH 中止调用时 `finalizeContent` 把内容换回去。
- **端到端**：真内核加假 Gateway，跑通第 6.1 节的例子。

## 7. 已经定下来的

### 用户定的

- 自己写 Python 工具，不用 DSH 的 PTC。
- 整个插件一个工具，不按 skill 分。每个内核都能调用所有 skill 的工具。
- 模型可以自己重置内核。
- 只调用机器人暴露的工具，也就是 Gateway 暴露的工具。
- 返回图片是 skill 的工具自己的事，插件不取帧。
- 不限制返回多少张图片。
- 工具报错后允许模型换办法重试：报错即停止后面的代码，结果返回给模型，由模型重试。
- 内核用的虚拟环境要能让模型自己往里装包。
- 现有工具里只有 `forge_tool_call` 改成返回真正的图片，其它三类不改。
- `forge_code` 里图片只有 `show()` 过才返回给模型。工具返回的图片不自动返回，最后一行表达式也只回显文字。

2026-12-17 看过外部审查后定的：

- 每个 DSH 对话（session）一个内核，虚拟环境共用。
- 不做沙箱，实验环境用不着。
- 不做安全检查：模型代码里的 `try`/`except`/`finally` 不拦，核心层不拦后续调用；停止和取消尽力而为；失败和异常的信息要让模型全部掌握。
- 用户点停止和超时时，代码里抛 Python 自带的 `KeyboardInterrupt`。
- 动作被别人停掉算普通异常，是 `ToolError` 的子类。
- 停止之后代码里再发的调用，比如 `finally` 里的，照常发出，不拦。
- 按审查意见改这几处：完整的调用记录；用 `finalizeContent` 补回被中止的结果；严格按 Forge 2 协议判定；事件流用不了时改为轮询。
- 一段代码可以同时发出多个工具调用，再分别等结果（`start`）。
- 停止、`reset`、对话结束时，这个对话还在执行的调用尽力停下。停不下来的，用现有的 `forge_runtime_stop`（`force`）或命令行 `forge stop --force` 停掉整个 skill，不再新增别的强制手段。
- 失败之后怎么办由模型自己决定。提示词里“失败本轮即终止、不许改参数重试”这两条不再管 `forge_code`。
- 开发放在新分支 `feature/forge-code`。公司规范里 `main`、`dev` 是官方只读分支。
- 按第二轮审查改这几处：管道的错误处理；输出改用管道；Gateway 派发前的拒绝判失败；停止之后才到的未标记调用不发出；子线程等工具时的停止；以及几处小问题（`forge_code` 发的调用不设客户端时限，事件流报错也转轮询，`show()` 的浮点数组，参数显示，虚拟环境的并发和退路，`finalizeContent` 的缓存键，提示词的范围）。

2026-12-18 看过代码审查后定的：

- 后台线程、子进程在一段代码结束之后写出的内容不丢，放进下一次结果的最前面，单独标出。
- 旧句柄按句柄自己拿到时的 runtime 启动时间检查，重新 `forge.skill()` 不会让旧句柄恢复可用。
- `cancel()` 之后再 `wait()` 抛 `ToolStopped` 的行为不改，只改说明：`ToolStopped` 也包括代码自己取消和点停止取消的调用。
- 代码里不留计划的任务编号，不留只给测试用的选项（`graceMs` 改由测试对实例打补丁）。
- 看过 Codex 的审查后：失败回执里带 invocation id、又不是派发前拒绝的，跟踪到终态（照 PAOS core）；读状态只有 404 才停止轮询；停止之后读最终结果也受 5 秒限制；未知工具由核心层拒绝并记进调用记录；`OUTCOME_UNKNOWN` 在状态和结果的任何一处出现都判未知。`reset` 不抢占正在执行的代码，只改第 6.4 节的措辞。

### 我定的

请逐条看一下，不同意的直接改。

1. 工具名 `forge_code`，参数 `code`、`reset`、`timeout_ms`。默认 5 分钟，不设上限。
2. 会话里的入口是 `forge` 对象和 skill 句柄，工具 id 就是属性路径。这样写出来的代码接近两个参考项目里的 `robot.xxx(...)`。
3. 工具返回的图片在代码里是 `Image` 对象。代码能拿到字节继续处理，也能直接把它当参数传给别的工具。
4. `show()` 接受 `Image` 对象、含图片的工具返回值、路径、字节、numpy 数组、PIL 图像、matplotlib 图。
5. 文字输出也不截断。理由与用户对图片的决定相同。
6. 异常的层次照官方 `forge-tool` 客户端：`OutcomeUnknown`、`ToolStopped` 都是 `ToolError` 的子类，结果未知的 `retryable` 固定为 `False`。
7. 调用记录只在代码没正常跑完、被停止过、或有调用没成功或被请求过取消时附上；全部成功时不附。记录里的图片只写摘要。
8. 请求取消后等待确认的时限是 5 秒，与 Forge 官方客户端的默认值相同；停止时要取消的几个调用同时进行，各等各的。内核被打断后 5 秒不结束就杀掉。
9. 不加新的配置项，`forge_code` 始终注册。配置要在两处校验（cordis 的 `Config` 和核心层的 `validateConfig`），还要改配置页，第一版不值得。
10. 虚拟环境放在 `<forge home>/support/code-venv`，第一次用的时候自动创建，带 pip，不预装任何库。`reset` 保留装过的包。
11. 内核进程继承插件进程的环境变量。装包要用到代理和镜像的设置。
12. 事件流用不了时每 200 ms 读一次状态。这个轮询只对 `forge_code` 打开，现有工具的行为不变。
13. `kernel.py` 作为真实的 `.py` 文件随包发布，不嵌在 TypeScript 字符串里。这样可以单独运行和检查。
14. 事件日志里每次执行记一条 `code.run`，不含代码全文和图片。每个工具调用仍由 `toolCall` 照常记录。
15. 没有 session id 的调用共用一个内核。工作目录名由 session id 把字母、数字、`_`、`-` 以外的字符换成 `_` 得到。
16. Gateway 用 4xx 回答、错误码却是 `OUTCOME_UNKNOWN` 时判未知。官方客户端在这里判失败，这一条是按本设计“任何一处出现都判未知”补的。
17. 第一版只支持 Forge 2 的 skill，Forge 1 的明确拒绝。理由：判定规则没有对着 Forge 1 的 Gateway 核实过，判错的后果是失败被当成成功；项目本身也锁定 Forge 2.x。
18. 内核只看协议层的成败，不解读 `outputs` 里的状态字段（第 6.4 节）。理由：解读 `outputs` 就等于把某类 skill 的约定写进内核。
19. 普通调用对会话和动作一样等到结束；要在后台跑会话用 `start`（第 6.4 节）。
20. skill 的工具用第 6.5 节的 JSON 形状带图片。
21. `start` 的写法：`arm.start(tool_id, ...)` 返回 `Call`，有 `wait(timeout=None)`、`cancel()`、`done()` 和 `invocation_id`。动作和会话被 Gateway 拒绝受理时在 `start` 就抛；查询的拒绝和执行失败在 `wait` 时抛。多个线程同时调用工具仍然排队。
22. 输出用一根管道传给核心层，每段代码前后各写一行标记来分段（第 6.6 节）。
23. 参数显示：`anyOf`、`oneOf` 去掉 `null` 后展开，`$ref` 指向 `$defs` 的展开，有默认值的写成 `名字: 类型 = 默认值`。
24. 虚拟环境：uv 建不出来时改用 `python3 -m venv`；同时首次使用只建一次。
25. `forge_code` 发出的查询不设客户端 HTTP 时限、请求里不写 `timeout_ms`；动作和会话的发出请求仍用插件的 HTTP 时限。接口地址和工具类别用 `forge.skill()` 时核心层拿到的清单（第 6.4 节）。
26. Gateway 派发前拒绝的 5 个错误码判失败，照 PAOS core 的处理（第 6.4 节）。
27. `show()` 的浮点和布尔数组按第 6.5 节的办法转成 8 位整数。

## 8. 需要用户确认的问题

目前没有。

## 9. 留给实现者决定的

- 内核与核心层之间消息的具体字段。
- 文字结果和调用记录的具体排版，`print(句柄)`、`help()` 和 `Call` 句柄的排版。
- `show()` 对各类对象的具体转换办法。
- 创建虚拟环境的具体命令。
- `presentCall` 的标题。
- 事件 `code.run` 的字段。
- 测试文件怎么划分。
- 构建时把 `kernel.py` 复制进 `lib/` 的方式。
- `check-dsh-surface.mjs` 的模块清单是否加入附件库和模型服务所在的包。

## 10. 依据

读源码或在本机试过的：

- DSH 0.2.2-rc.1 的 `defineTool` 有 `presentCall`，`exec` 带 `signal`。来源：npm 包 `@deepseek-ai/dsh-tools@0.2.2-rc.1` 的类型声明。
- DSH 的工具怎么把图片交给模型：存入附件库，在结果内容里放图片块。来源：DSH 源码里的 `read_image` 工具（`packages/fs/tool-fs/src/read-image.ts`）；npm 包 `@deepseek-ai/dsh-mcp-client@0.2.2-rc.1`。
- 模型声明为纯文本时，DSH 在发请求时把图片换成一行文字；模型适配器在每张图旁边放一行带图片名字的说明。来源：npm 包 `@deepseek-ai/dsh-llm@0.2.2-rc.1` 的 `projectImagesForTextModel` 和 `requestImageHandleText`。
- Gateway 的返回形状、成败判定和取消流程。来源：`forge-tool` 2.1.0 的 `loopback_client.py`，`adapter-forge-gateway` 的 README。
- Forge 的工具消息只带小的 JSON，图片留在数据面。来源：`forge` 仓库的 `interfaces/forge_tool/ARCHITECTURE.md` 第 7 节。
- 官方节点把状态写在 `outputs` 里的例子。来源：本仓库的 `docs/M1-M3-acceptance.md`、`docs/performance.md`。
- Node 用专用管道与 Python 通信；`SIGINT` 能打断“等待答复”和“死循环”两种状态；写到标准输出的内容不干扰通信。在 Node 22.22.1 和 Python 3.14.4 上试过。
- `python3 -m venv` 离线约 1 秒建好环境并带 pip；`uv venv --python 3.12` 默认不带 pip，加 `--seed` 才带。在本机试过。
- DSH 的停止按钮调用 `agent.cancel({ kind: 'user' }, { keepInbox: true })`，对话循环把这一轮的中止信号原样交给工具，就是 `exec.signal`。工具返回后信号已经中止的，结果被换成 `Error: tool call aborted`；`finalizeContent` 对这种结果照样调用。来源：npm 包 `@deepseek-ai/dsh-agent`、`dsh-agent-loop`、`dsh-tools` 0.2.2-rc.1。
- `exec.agent.id` 是对话的 session id；插件可以用 `ctx.on('agent/disposed', …)` 知道对话结束，`dsh-permission-presets` 就是这样监听 `agent/created` 的。来源同上。
- 官方 `forge-tool` 2.1.0 客户端：`GatewayOutcomeUnknown`、`GatewayStopped` 都是普通异常；查询的 `result.status` 不是 `succeeded` 一律算失败；非 2xx 响应里的 `error` 对象保留。来源：`loopback_client.py`。
- 官方节点库默认每个操作同一时间只执行一个（`max_concurrency` 默认 1），多出来的调用返回 `FORGE_ENDPOINT_CAPACITY`。来源：`forge-tool` 2.1.0 的 `handler.py`。
- 插件现有的 HTTP 客户端在非 2xx 时只留一句文字；`waitInvocation` 遇到事件接口 404/405/501、返回格式不对、重连次数用完时，会在动作没结束时返回或抛错。来源：本仓库 `packages/core/src/tool-client.ts`。
- `forge-image-probe` 的 `text_image.render` 按第 6.5 节的约定返回 PNG。来源：它的 `gateway.yaml` 和节点源码。
- 插件级、没有作用域标签的监听器能收到所有对话的 `agent/disposed`。来源：`@deepseek-ai/dsh-scope@0.2.2-rc.1` 的 `scopeTarget`。
- Gateway 1.1.2 起，派发前的拒绝回 503 并带 `FORGE_TOOL_GATEWAY_BUSY` 等错误码，这时调用没有发下去。来源：PAOS core 的 `PhyAgentOS/forge/task.py` 和它的测试 `tests/test_forge_action_rejection_status.py`。没有看 Gateway 源码。
- 官方 `forge-tool` 客户端的请求体里只有 `arguments`，不写 `timeout_ms`，默认 HTTP 时限 30 秒。来源：`loopback_client.py`。
- 输出存在普通临时文件里时，子进程往 `/dev/stdout` 写会清掉前面的内容，还留下一串空字节。在本机复现过。
- 内核进程在插件读写管道的过程中死掉，管道报错没人处理时，Node 进程直接退出（`Unhandled 'error' event`，ECONNRESET）。在本机 Node 22.22.1 上复现过。
- Node 用 `'pipe'` 给子进程的 fd 1 是 socket，子进程 `echo two > /dev/stdout` 报 `No such device or address`。在本机复现过。
- `_thread.interrupt_main()` 叫不醒主线程里的长 `sleep`，要等它结束才停；对主线程发真的 `SIGINT`（`signal.pthread_kill`）会打断它。计划审查在本机试过。

还没有验证的：

- 没有在真实的 DSH 里跑过图片入库这条路径。
- 没有对真实的 Gateway 测过取消。
- `forge-image-probe` 只看过源码，还没有用 `forge_code` 实际调用过。
- `finalizeContent` 补回内容，特别是图片块，没有在真实的 DSH 里试过。外部审查说它在真实宿主里验证过文字部分。
- 对话压缩或清空之后 session id 变不变。第二轮审查说压缩后不变，我没有核实。
- 输出改用管道、用标记分段的做法，要在实现时验证。
- Gateway 自己的超时（`gateway.yaml` 的 `invoke_timeout_ms`）到了以后报 `stopped` 还是 `failed`。
- 官方运动节点在 Forge 2 下失败时，协议层报的是成功还是失败，没有查到源码。
