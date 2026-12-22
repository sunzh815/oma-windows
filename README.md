# OMA Windows

**Open Multi-Agent** 通过一个本地 MCP 服务，在 Windows 上协调 Codex、Antigravity 和 DeepSeek Harness。

[快速开始](#快速开始) · [安装与配置](docs/setup.md) · [任务计划](examples/api-review.json) · [MCP 工具](#mcp-工具)

在已经接入 OMA 的编程助手里，你可以直接描述分工。

> 用 OMA 评审下面这份 API 变更。让 Antigravity 找出受影响的调用方，DeepSeek Harness 根据分析结果拟一份迁移方案，最后由 Codex 检查兼容性和回滚条件。只给评审意见，不改代码。

编程助手把分工和输入材料写成一份任务计划。OMA 校验计划，按依赖关系调用各个 CLI，把上一步的输出交给下一步。下次评审同类变更时，可以直接复用这份计划。

## 工作原理

```mermaid
flowchart TD
    Client["编程助手 · MCP 客户端"] -->|提交计划| Host["OMA · 本地 MCP 服务"]
    Host -->|进度与结果| Client
    Host -->|进程| Codex["Codex CLI"]
    Host -->|ACP| AGY["Antigravity CLI"]
    Host -->|本地桥接| DSH["DeepSeek Harness"]
```

- **分工**　用 `preferredAgent` 指定执行者，`dependsOn` 声明前置任务。指定的智能体缺少所需能力时，校验会报错，不会自动换人。
- **选模**　Codex 和 Antigravity 的文本任务可以逐项选择模型和推理深度。省略 `model` 和 `thoughtLevel` 时，OMA 会结合任务类型和当前可用模型自动选择。可先[预览选择](docs/setup.md#逐任务选模)。
- **权限**　每个智能体有独立的[能力配置](agents/registry.template.json)。启用文本任务后，文件读写、命令执行和持久会话仍需单独授权。
- **运行记录**　每次执行都有独立的 `runId`。用它查看进度、取消运行，或配合 `taskId` 取回某一步的输出。

OMA 在本机调度任务并保存运行记录。各 CLI 沿用自己的登录账号，任务内容和中间结果会发送给相应的模型服务。

## 接口变更评审

[示例计划](examples/api-review.json)评审一项具体改动。将 `GET /v1/jobs` 响应中的 `job_id` 改为 `id` 时，旧版 CLI 仍用 `job_id` 拼接详情页地址，而监控脚本只读取 `state`。

| 任务 | 执行者 | 交付内容 |
| --- | --- | --- |
| `impact` | Antigravity | 逐个检查调用方，说明哪些行为会受影响 |
| `migration` | DeepSeek Harness | 根据影响分析拟定发布顺序、旧字段移除条件和回滚方案 |
| `audit` | Codex | 分别评审直接改名和分阶段迁移，给出发布建议与验收用例 |

示例的输入都在 JSON 文件里。运行时无需读取业务仓库，也不会调用实际接口或发布服务。

## 快速开始

需要 Windows x64、PowerShell 7 和 Node.js 24.16 或更高版本。请在云盘同步目录外运行以下命令。

```powershell
git clone https://github.com/sunzh815/oma-windows.git
cd oma-windows
npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
npm.cmd ci --prefix src/autonomy/runtime --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
node setup.cjs
npm.cmd test
```

测试使用真实调度器和三个模拟智能体，无需模型账号。按[安装与配置](docs/setup.md)完成 CLI 登录、启动桥接服务并启用文本任务后，就可以运行评审。

```powershell
# 校验计划，查看分工
node scripts/api-review.cjs

# 调用三个模型，可能消耗账号额度
node scripts/api-review.cjs --run
```

## MCP 工具

同一台电脑上有多个助手在派任务时，可以先查 `queue`，再把急件调到前面。想确认 Codex 启动时用了哪个模型，或 AGY 有没有切到指定的推理深度，查看任务报告中的 `observations`。详见[调度与执行核验](OMA-调度与执行核验.md)。

[工作流与工程验收](OMA-接管与验收.md)介绍了任务接管、反例复测、额度预留和隐藏测试。

[服务入口](scripts/oma-mcp-stdio.js)通过标准输入输出与客户端通信。运行较长的计划时，可以给 `oma_run_plan` 传入 `waitForCompletion: false`，随后用返回的 `runId` 查询进度。

| 工具 | 用途 |
| --- | --- |
| `oma_workflow` | 预览、执行、接管、复测和比较任务 |
| `oma_project_memory` | 管理仅限 OMA 的项目记录 |
| `oma_get_capabilities` | 查看当前可用的智能体和可调度能力 |
| `oma_validate_plan` | 校验任务依赖、分工和所需权限 |
| `oma_run_plan` | 提交任务计划 |
| `oma_get_run` / `oma_cancel_run` | 查询进度或取消运行 |
| `oma_get_task_result` / `oma_get_artifacts` | 获取单步结果或列出产物 |

Antigravity 文本任务默认有 90 秒。假如第 89 秒还有新内容，OMA 会等到第 134 秒。后续输出可以继续延长等待时间，最长 5 分钟。用 `oma_get_run` 查看[进度和剩余时间](docs/setup.md#动态超时)。

## 上游项目与许可

本仓库提供 Windows 集成与调度代码，安装时从 npm 拉取 [Open Multi-Agent Core 1.19.0](https://github.com/open-multi-agent/open-multi-agent) 和 [DeepSeek Harness 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness)。补丁见 [dsh-runtime](dsh-runtime/)。第三方许可见 [Open-Multi-Agent-MIT.txt](notices/Open-Multi-Agent-MIT.txt) 和 [DeepSeek-MIT.txt](notices/DeepSeek-MIT.txt)。
