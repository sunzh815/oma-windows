# 安装与配置

[返回 OMA Windows](../README.md) · [接口变更评审计划](../examples/api-review.json)

## 本地测试

需要 Windows x64、PowerShell 7 和 Node.js 24.16 及以上版本。请把仓库克隆到同步盘外的普通本地目录，避开符号链接和多重硬链接。

```powershell
git clone https://github.com/sunzh815/oma-windows.git
cd oma-windows
npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
node setup.cjs
npm.cmd test
```

首次运行 `node setup.cjs` 会生成本地配置、工作区和注册表，重跑不会重置授权。`npm.cmd test` 用三个模拟智能体测试调度和结果传递，不消耗模型额度。

## 接入真实模型

以下步骤会为本机的三个 CLI 配置文本任务。模型请求由各自的账号发出。请先确认你愿意将任务输入和中间结果发送给相应服务。

### Codex 与 Antigravity

先装好并登录 Codex CLI 与 Antigravity CLI，确保能找到 `codex.exe` 和 `agy.exe`。[ACP 客户端](../src/agents/integrations/antigravity/acp-client.js) 会核对 `agy.exe` 的文件指纹，需使用指定的 1.6.1 构建。账号要能用 `gemini-4-hydrogen`。登录后确认 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 和 `%USERPROFILE%\.gemini\config\config.json` 存在。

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

`node scripts/api-review.cjs` 只校验计划和分工。加上 `--run` 才会把输入和中间结果发给模型，可能消耗账号额度。

```powershell
node scripts/api-review.cjs --run
```

脚本会打印本次的 `runId` 和每步输出。检查 `impact` 是否区分了旧版 CLI 和监控脚本，`migration` 是否保留了旧版 CLI 的兼容条件，`audit` 是否分别评审了原提案和迁移方案。示例只使用计划中提供的接口样本，不访问真实服务。

## 注册到 MCP 客户端

可以把 `generated/mcp.json` 里的 `oma` 条目合并到客户端配置里。如果用的是 Codex，也可以在项目根目录直接注册。已有同名服务时先核对原配置。

```powershell
codex mcp add oma -- node "$PWD\scripts\oma-mcp-stdio.js" codex-ui
```

完整工具列表见 [MCP 工具](../README.md#mcp-工具)。

## 权限与排错

[能力模板](../agents/registry.template.json) 为每个智能体定义了 16 项能力。初装时全部为 `NOT_VERIFIED`。`node setup.cjs --enable-text` 只把 7 项文本基础能力设为 `VERIFIED`。这里的 `VERIFIED` 表示本机已授权，模型能否正常响应还得实际跑一次。文件读写、命令执行、项目测试和持久会话仍需另行授权。

Git 默认忽略本地配置和日志。不要提交账号、令牌或会话文件，也不要对外开放端口 8765。

<details>
<summary>常见排错</summary>

- 遇 `ACP_READ_HOST_FILE_INVALID` 通常是目录在云盘同步中或经过符号链接、多重硬链接，重新克隆到普通本地目录。
- Antigravity 配置变过后，先核对改动再重跑 `node setup.cjs --enable-text`。
- OMA 默认给每个任务 90 秒。如果提前报 `HARD_TIMEOUT`，检查启动 OMA 时有没有设置 `OMA_EXECUTION_TIMEOUT_MS`（毫秒）。取消该设置并重启服务即可恢复默认值。Antigravity 文本任务上限仍是 90 秒。

</details>
