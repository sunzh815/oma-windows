# OMA Windows

用一个 MCP 服务协调 **Antigravity、DeepSeek Harness 和 Codex**。把任务写成带依赖关系的 JSON 计划，指定每一步由谁负责，再通过同一个接口检查权限、执行计划和读取结果。

[三智能体示例](examples/voltage.json) · [能力模板](agents/registry.template.json) · [MCP 入口](scripts/oma-mcp-stdio.js)

## 三个智能体怎样交接

示例使用 15 条虚构的电压采样。每一步只能从上一步的输出获取所需数据，最后可以手算核对。

| 步骤 | 智能体 | 工作 | 预期结果 |
| --- | --- | --- | --- |
| clean | Antigravity | 保留同一测点的最后一次读数，剔除离线记录 | 13 条有效记录 |
| stats | DeepSeek Harness | 按闭区间 [198, 235] 统计合格率 | A 为 75%，B 为 50%，C 为 80% |
| audit | Codex | 复核各组统计和加权总数 | 合格 9 条，总合格率 69.23%，B 线最低 |

## 从干净目录开始

使用 Windows x64、PowerShell 7 和 Node.js 24.16 或更新版本。请把项目放在普通本地目录。安全检查会拒绝经过符号链接或存在多个硬链接的部分文件。云盘同步期间遇到 `ACP_READ_HOST_FILE_INVALID`，请在同步范围外重新克隆。

```powershell
git clone https://github.com/sunzh815/oma-windows.git
cd oma-windows
npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
node setup.cjs
npm.cmd test
```

测试使用实际的 OMA 调度器和三个模拟执行端，无需模型账号。它检查任务分配和上下游数据传递，也检查目录越界、未授权命令与会话限制。

## 接入真实模型

1. 安装并登录 Codex CLI 和 Antigravity CLI。确认本机可找到 `codex.exe` 和 `agy.exe`。Antigravity 文本路径固定为 [ACP 客户端](src/agents/integrations/antigravity/acp-client.js) 所校验的 1.6.1 构建，账号需可用 `gemini-4-hydrogen`。登录后检查 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 和 `%USERPROFILE%\.gemini\config\config.json` 两个配置文件是否存在。
2. 安装 Python 3.12，在项目根目录运行以下命令。安装器为 DeepSeek Harness 安装固定版本、核验补丁和运行文件，并创建桥接服务的虚拟环境。

```powershell
py -3.12 install-dsh.py
node .\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js
```

在 DeepSeek Harness 里登录自己的账号，退出后启动桥接服务。默认使用 [deepseek-flash](harness-acp-bridge/oma-acp-model.yml)。请保持下面的终端运行，并让服务只监听本机回环地址。

```powershell
cd harness-acp-bridge
.\.venv\Scripts\python.exe -m app.api
```

3. 在另一个终端回到项目根目录，检查本机桥接状态。确认信任当前 CLI 和配置后，为本地注册表启用基础文本调度。

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
node setup.cjs --enable-text
node scripts/voltage.cjs
```

最后一条命令只校验计划和固定分工。加上 `--run` 才会将示例输入和中间结果发送给相应模型，可能消耗账号额度。

```powershell
node scripts/voltage.cjs --run
```

## 在 MCP 客户端中使用

将 `generated/mcp.json` 中的 `oma` 条目合并到支持该格式的客户端。也可以在项目根目录执行下面的命令，将服务注册到 Codex。已有同名服务时请先检查原配置。

```powershell
codex mcp add oma -- node "$PWD\scripts\oma-mcp-stdio.js" codex-ui
```

| 用途 | MCP 工具 |
| --- | --- |
| 查询可调度能力与权限范围 | `oma_get_capabilities` |
| 校验计划和分工 | `oma_validate_plan` |
| 执行计划 | `oma_run_plan` |
| 查看进度或取消 | `oma_get_run`、`oma_cancel_run` |
| 获取单步结果或产物 | `oma_get_task_result`、`oma_get_artifacts` |

## 权限与本地数据

- 每个智能体有 16 项能力定义。初始状态全部为 `NOT_VERIFIED`。显式使用 `--enable-text` 后，注册表用 `VERIFIED` 标记 7 项基础文本调度权限。这表示本机操作者同意启用，实际可用性还取决于运行环境、账号和模型。安装脚本不生成实测证据。
- 文件读写、命令、项目测试和持久会话等操作仍需单独验证与授权。仓库不分发原机器的授权记录，也不提供一键启用全部能力的脚本。
- 本地注册表、桥接配置、工作区、运行记录和日志默认由 Git 忽略。提交改动前应检查暂存区。Antigravity 配置变化后，先核对变化，再重新执行 `node setup.cjs --enable-text`。
- 桥接服务按本机使用设计。请勿将端口 8765 暴露给其他设备，也请勿将账号、令牌或会话文件放入仓库。

## 上游项目

本仓库提供 Windows 集成与调度代码。安装时从 npm 获取 [Open Multi-Agent Core 1.19.0](https://github.com/open-multi-agent/open-multi-agent) 和 [DeepSeek Harness 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness)。DeepSeek 回执补丁见 [dsh-runtime](dsh-runtime/)。第三方许可见 [Open Multi-Agent](notices/Open-Multi-Agent-MIT.txt) 和 [DeepSeek](notices/DeepSeek-MIT.txt)。这些许可各自适用于对应的上游代码。
