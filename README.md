# OMA Windows

OMA 是一个运行在 Windows 上的[本地 MCP 服务](scripts/oma-mcp-stdio.js)。在一份 JSON 计划里写清楚 Antigravity、DeepSeek Harness 和 Codex 各做哪一步，OMA 就会调用你装好的 CLI，按依赖关系传递结果。

比如这页 README，就是 Codex 通过 OMA 交给 Antigravity 起草，再由 Codex 核对、编辑和发布的。

单次问答，直接打开常用的 CLI 就够了。如果你每周都要在几个终端之间来回复制结果，还得检查有没有贴错版本、漏掉复核要用的数据，就值得把这套分工写成一份能反复用的计划。

## 68.33% 和 69.23%，哪个对？

[电压采样示例](examples/voltage.json)里，三条线路的合格率分别是 75%、50% 和 80%。直接取平均，得到 **68.33%**。但如果问的是“所有读数里有多少合格”，光看这三个百分比就答不上来。

三条线路分别有 4、4、5 条有效读数，第三条线路多了一条。要让 Codex 能独立复算，计划里特意让 DeepSeek Harness 把清洗后的读数和统计结果一起交给它。

| `taskId` | `preferredAgent` | `dependsOn` | 这一步交出什么 |
| --- | --- | --- | --- |
| `clean` | `antigravity` | `[]` | 15 条虚构读数中，测点 `a2` 保留后来的 220，丢掉 190，再剔除离线的 `b5`，剩 13 条 |
| `stats` | `deepseek_harness` | `["clean"]` | 按区间 [198, 235] 统计，A 线 3/4、B 线 2/4、C 线 4/5，附上各线读数 |
| `audit` | `codex` | `["stats"]` | 复算出 (3 + 2 + 4) / 13 = 9/13，合格率为 **69.23%**。B 线最低，越界的两条是 197 和 237 |

## 换一批数据，沿用同一份计划

`preferredAgent` 指定谁来做，`dependsOn` 写明要等哪一步。比如 `audit` 依赖 `stats`，所以 Codex 收到的是这次统计的结果。指定的智能体缺少所需权限时，计划校验会报错，不会临时换人。

每次运行都有自己的 `runId`。如果两次统计结果不同，可以用各自的 `runId` 和同一个 `taskId`（比如 `clean`）调用 `oma_get_task_result` 取回两份输出，先看看输入的读数差在哪儿。

OMA 在本机调度并记录任务，调用模型仍用各个 CLI 自己的账号。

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

运行结束后，可以对照上表检查三个步骤的输出。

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
