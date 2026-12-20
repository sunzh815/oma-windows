# OMA Windows

让 Antigravity 清洗数据，交给 DeepSeek Harness 做统计，再让 Codex 复核。手动跑一遍，得在三个终端之间来回复制结果。

OMA 是一个运行在 Windows 上的[本地 MCP 服务](scripts/oma-mcp-stdio.js)。在 [JSON 计划](examples/voltage.json)里写清每一步交给谁、依赖哪一步，OMA 就会按顺序把结果传下去。

## 先跑通本地测试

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

先装好并登录 Codex CLI 与 Antigravity CLI，确保能找到 `codex.exe` 和 `agy.exe`。[ACP 客户端](src/agents/integrations/antigravity/acp-client.js) 会核对 `agy.exe` 的文件指纹，需使用指定的 1.6.1 构建。账号要能用 `gemini-4-hydrogen`。登录后确认 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 和 `%USERPROFILE%\.gemini\config\config.json` 存在。

安装 Python 3.12 后，在项目根目录运行下面两条命令。第一条安装 DeepSeek Harness，校验并应用仓库自带的补丁。第二条打开 CLI，登录后退出。

```powershell
py -3.12 install-dsh.py
node .\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js
```

启动桥接服务，保持这个终端运行。服务默认使用 [deepseek-flash](harness-acp-bridge/oma-acp-model.yml)，只监听本机回环地址。

```powershell
cd harness-acp-bridge
.\.venv\Scripts\python.exe -m app.api
```

另开一个 PowerShell 窗口，回到项目根目录。先检查桥接服务是否正常，再启用文本调度，查看示例任务的分工。

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
node setup.cjs --enable-text
node scripts/voltage.cjs
```

`node scripts/voltage.cjs` 只校验计划和分工。加上 `--run` 才会把输入和中间结果发给模型，可能消耗账号额度。

```powershell
node scripts/voltage.cjs --run
```

示例里有 15 条虚构的电压读数。A 线的 `a2` 测了两次，只留后一次的 `220`，丢掉 `190`。B 线的 `b5` 是 `offline`，也要去掉。这样就能对上第一步的 13 条记录。

| 步骤 | 智能体 | 分工 | 核对结果 |
| --- | --- | --- | --- |
| clean | Antigravity | 保留同测点最后读数，剔除离线项 | 13 条有效记录 |
| stats | DeepSeek Harness | 按闭区间 [198, 235] 统计合格率 | A 75%，B 50%，C 80% |
| audit | Codex | 复核各组统计和加权总数 | 合格 9 条，总合格率 69.23%，B 线最低 |

## 注册到 MCP 客户端

可以把 `generated/mcp.json` 里的 `oma` 条目合并到客户端配置里。如果用的是 Codex，也可以在项目根目录直接注册。已有同名服务时先核对原配置。

```powershell
codex mcp add oma -- node "$PWD\scripts\oma-mcp-stdio.js" codex-ui
```

<details>
<summary>7 个 MCP 工具</summary>

查询能力与校验计划用 `oma_get_capabilities` 和 `oma_validate_plan`。启动、查看和取消运行用 `oma_run_plan`、`oma_get_run` 和 `oma_cancel_run`。拿单步结果和产物用 `oma_get_task_result` 和 `oma_get_artifacts`。

</details>

## 权限与排错

[能力模板](agents/registry.template.json) 为每个智能体定义了 16 项能力。初装时全部为 `NOT_VERIFIED`。`node setup.cjs --enable-text` 只把 7 项文本基础能力设为 `VERIFIED`。这里的 `VERIFIED` 表示本机已授权，模型能否正常响应还得实际跑一次。文件读写、命令执行、项目测试和持久会话仍需另行授权。

Git 默认忽略本地配置和日志。不要提交账号、令牌或会话文件，也不要对外开放端口 8765。

<details>
<summary>常见排错</summary>

- 遇 `ACP_READ_HOST_FILE_INVALID` 通常是目录在云盘同步中或经过符号链接、多重硬链接，重新克隆到普通本地目录。
- Antigravity 配置变过后，先核对改动再重跑 `node setup.cjs --enable-text`。
- OMA 默认给每个任务 90 秒。如果提前报 `HARD_TIMEOUT`，检查启动 OMA 时有没有设置 `OMA_EXECUTION_TIMEOUT_MS`（毫秒）。取消该设置并重启服务即可恢复默认值。Antigravity 文本任务上限仍是 90 秒。

</details>

## 上游项目与许可

本仓库提供 Windows 集成与调度代码，安装时从 npm 拉取 [Open Multi-Agent Core 1.19.0](https://github.com/open-multi-agent/open-multi-agent) 和 [DeepSeek Harness 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness)。补丁见 [dsh-runtime](dsh-runtime/)。第三方许可见 [Open-Multi-Agent-MIT.txt](notices/Open-Multi-Agent-MIT.txt) 和 [DeepSeek-MIT.txt](notices/DeepSeek-MIT.txt)。
