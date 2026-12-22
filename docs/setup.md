# 安装与配置

[返回 OMA Windows](../README.md) · [接口变更评审计划](../examples/api-review.json)

## 本地测试

需要 Windows x64、PowerShell 7 和 Node.js 24.16 及以上版本。请把仓库克隆到同步盘外的普通本地目录，避开符号链接和多重硬链接。

```powershell
git clone https://github.com/sunzh815/oma-windows.git
cd oma-windows
npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
npm.cmd ci --prefix src/autonomy/runtime --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
node setup.cjs
npm.cmd test
```

首次运行 `node setup.cjs` 会生成本地配置、工作区和注册表，重跑不会重置授权。`npm.cmd test` 用三个模拟智能体测试调度和结果传递，不消耗模型额度。

## 接入真实模型

以下步骤会为本机的三个 CLI 配置文本任务。模型请求由各自的账号发出。请先确认你愿意将任务输入和中间结果发送给相应服务。

### Codex 与 Antigravity

先装好并登录 Codex CLI 与 Antigravity CLI，确保能找到 `codex.exe` 和 `agy.exe`。[ACP 客户端](../src/agents/integrations/antigravity/acp-client.js) 会核对 `agy.exe` 的文件指纹，需使用指定的 1.6.1 构建。Codex CLI 需支持 `app-server` 的 `model/list`，Antigravity 需能通过 ACP 列出可用模型。登录后确认 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 和 `%USERPROFILE%\.gemini\config\config.json` 存在。

### DeepSeek Harness

安装 Python 3.12 后，在项目根目录运行下面两条命令。第一条安装 DeepSeek Harness，校验并应用仓库自带的补丁。第二条打开 CLI，登录后退出。

```powershell
py -3.12 install-dsh.py
node .\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js
```

启动桥接服务，保持这个终端运行。服务默认使用 [deepseek-flash](../harness-acp-bridge/oma-acp-model.yml)，只监听本机回环地址。

```powershell
cd harness-acp-bridge
.\.venv\Scripts\python.exe -m app.api
```

### 启用文本任务

另开一个 PowerShell 窗口，回到项目根目录。先检查桥接服务是否正常，再启用文本调度，查看示例任务的分工。

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
node setup.cjs --enable-text
node scripts/api-review.cjs
```

`node scripts/api-review.cjs` 会读取本机 CLI 的模型清单，校验分工并预览选模。加上 `--run` 才会把输入和中间结果发给模型，可能消耗账号额度。

```powershell
node scripts/api-review.cjs --run
```

脚本会打印本次的 `runId` 和每步输出。检查 `impact` 是否区分了旧版 CLI 和监控脚本，`migration` 是否保留了旧版 CLI 的兼容条件，`audit` 是否分别评审了原提案和迁移方案。示例只使用计划中提供的接口样本，不访问真实服务。

## 注册到 MCP 客户端

可以把 `generated/mcp.json` 里的 `oma` 条目合并到客户端配置里。如果用的是 Codex，也可以在项目根目录直接注册。已有同名服务时先核对原配置。

```powershell
codex mcp add oma -- node "$PWD\scripts\oma-mcp-stdio.js" codex-ui
```

工程任务默认读取当前 OMA 克隆的本地提交，要求 origin 指向本仓库。若要启用可选的 Python 语法检查，给 `OMA_PYTHON` 设置本机可信 Python 解释器的绝对路径。参阅[工作流说明](../OMA-接管与验收.md)。

完整工具列表见 [MCP 工具](../README.md#mcp-工具)。

## 逐任务选模

启用文本任务并重连 OMA 后，调用 `oma_get_capabilities` 查看 `codexTextRouting.models` 和 `agyTextRouting.models`。每个进程按需缓存 60 秒，传入 `{"refreshModels":true}` 可立即刷新。Antigravity 探测需要空闲的 ACP 会话。

在[示例计划](../examples/api-review.json)里，`impact` 和 `audit` 都由 OMA 自动选模。要单独调整 `audit`，在该任务对象里加上 `"thoughtLevel": "high"`。也可以用 `model` 填写当前清单中的模型 ID。校验时会拒绝不可用的组合。

- OMA 使用本地规则判断任务类型、文字长度和依赖数量。Codex 会参考 CLI 返回的模型简介和支持档位，Antigravity 的类型偏好见 [agy-text-routing.json](../config/agy-text-routing.json)。
- Codex 的 `OMA_CODEX_MODEL` 和 `OMA_CODEX_REASONING_EFFORT` 提供默认值。任务字段优先，填 `"auto"` 可恢复该项自动选择。
- `oma_validate_plan` 的 `resolvedAssignments[].agy` 和 `.codex` 给出选择依据。运行结束后，`agy.confirmed` 是会话确认的设置，`codex.launched` 是 CLI 收到的启动参数。清单变化时，自动选择的执行结果可能与预览不同。

## 动态超时

Antigravity 的初始窗口为 90 秒。每次收到当前会话非空的回答或推理片段，OMA 把截止点设为初始窗口结束时间与最近一次进度后 45 秒中较晚的时间，最长 300 秒。空片段、心跳和状态通知不续时。进度统计只保留时间和计数。

对耗时任务，调用 `oma_run_plan` 时传入 `waitForCompletion: false`，在同一连接用 `runId` 调用 `oma_get_run`。查看 `agyProgress` 中的 `idleForMs`、`remainingMs` 和 `extendedByMs`，或用 `oma_cancel_run` 停止。任务结束后的 `agy.deadline.reason` 会区分首次无进度、续时后静默和达到上限。客户端本身的请求超时仍独立生效。

选模和动态超时适用于无工具的 `owner` 和 `researcher` 文本任务。文件操作、命令、测试、专门评审和持久会话沿用原策略。

## 权限与排错

[能力模板](../agents/registry.template.json) 为每个智能体定义了 16 项能力。初装时全部为 `NOT_VERIFIED`。`node setup.cjs --enable-text` 只把 7 项文本基础能力设为 `VERIFIED`。这里的 `VERIFIED` 表示本机已授权，模型能否正常响应还得实际跑一次。文件读写、命令执行、项目测试和持久会话仍需另行授权。

Git 默认忽略本地配置和日志。不要提交账号、令牌或会话文件，也不要对外开放端口 8765。

<details>
<summary>常见排错</summary>

- 遇 `ACP_READ_HOST_FILE_INVALID` 通常是目录在云盘同步中或经过符号链接、多重硬链接，重新克隆到普通本地目录。
- Antigravity 配置变过后，先核对改动再重跑 `node setup.cjs --enable-text`。
- 如果提前报 `HARD_TIMEOUT`，检查启动 OMA 时有没有设置 `OMA_EXECUTION_TIMEOUT_MS`（毫秒）。显式设置的时限会限制动态续时。取消该设置并重启服务即可恢复默认值。

</details>
