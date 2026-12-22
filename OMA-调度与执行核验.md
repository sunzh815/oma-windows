# 调度与执行核验

提交前先看一眼预计分工。下面是给 `oma_workflow` 的参数，`preview` 不会调用模型。

```json
{
  "action": "preview",
  "spec": {
    "goal": "评审修改后的超时策略，写出一个会误判进度的例子",
    "priority": "normal",
    "modelEvidence": "observed",
    "waitForQuota": true,
    "allowDeepSeek": false,
    "memory": { "project": "oma", "auto": true }
  }
}
```

先看 `preferredRoutes`、`strategy` 和 `minimumCalls`。决定执行后再把 `action` 改成 `start`。后续用返回的 `jobId` 查询 `status` 或 `report`。

## 谁真的运行了任务

每次尝试的 `observations[].evidence` 分开记录选择结果、派单记录、启动参数和会话确认。模型或推理深度与计划冲突时，OMA 拒收结果，按原有授权和预算决定是否再试。指定模型的步骤不会擅自换成其他模型。

| modelEvidence | 接受条件 |
| --- | --- |
| report（默认） | 没有矛盾时允许缺少证据，标为 unknown。 |
| observed | 要求 Codex CLI 的实际启动参数，或 AGY 的会话确认。 |
| confirmed | 仅接受会话确认，目前只有 AGY 能提供。需要独立复核的任务应使用 observed。 |

启动参数无法证明服务商后端实际执行的是哪一个模型。AGY 的记录来自会话状态。进度只保存计数和时间。连续重复的长文本块（折叠空格后至少 32 个字符）不再续时。默认首段等待 90 秒，收到新进度后至少保留 45 秒，单次上限 300 秒。返工再次提交已被退回的相同草稿会触发 `REVISION_LOOP`。

## 多个客户端一起派单

共享同一运行目录的 `oma_workflow` 按执行器排队，每个执行器同时接受一个调用。使用 `urgent`、`normal` 或 `background`，每等两分钟提升一档。已启动的调用继续运行。在队列中只显示自己客户端的任务 ID，其他客户端按数量汇总。直接使用 `oma_run_plan` 的调用不加入这条队列。

```json
{"action":"queue"}
{"action":"priority","jobId":"<jobId>","spec":{"priority":"urgent"}}
```

`waitForQuota` 默认关闭。开启后，在可选主力全部不可用且任务截止前有已知的额度恢复时间时，等到最早的恢复点再刷新用量。等待期间不占用执行器。暂停、取消、总时限仍有效。禁止动用备用额度请显式设 `allowDeepSeek: false`。

## 多人共享的内容

设 `shared: true` 开启任务内共享。先读版本号，再写入简短说明。

```json
{"action":"board","jobId":"<jobId>"}
{"action":"post","jobId":"<jobId>","spec":{"revision":0,"text":"边界用例还需覆盖只返回空白的进度块。"}}
```

后续草稿可以读取最近五条说明、同伴的状态、测试和文件摘要，以及通过复核的文本摘要。每一轮草稿固定输入。改需求或回滚后旧版说明不会混进新版。盲评不开放共享。不要提交账号信息、密钥或私密材料，参与任务的模型会收到提供给它们的上下文。

## 额外复核是否值得

`report.collaboration` 记录额外调用、返工、被采纳的反例及复核发现。可从 `preview.strategy` 查看决策理由、样本量和预计最低调用次数。只有显式启用 OMA 项目记忆才会读取这个客户端的同类历史。自动模式最多看最近 30 个同类型、同推理深度的合格单步任务。有复核记录的样本至少 8 个，其中至少 3 个且不少于三分之一曾发生纠正，才考虑为普通任务增加一轮复核。两个主力均可用且预算足够才会增加。手工配置优先，`adaptive: false` 可关闭。纠正记录不代表质量提升幅度。

## 本机项目检查

仅允许运行本机操作者审阅、绑定的 OMA 文件。原生程序拥有当前用户权限。每次复制到新的工作目录，以精简环境执行，限时两分钟。目录隔离无法代替操作系统沙箱。不要把工作流生成的未经审阅的源码或他人的构建脚本直接加入配置。

1. 参考 [检查模板](examples/native-checks.json) 在 `work/project-memory/native.json` 中填入需要的配置。保留需要的 profiles。工具路径用绝对路径。
2. 在 OMA 根目录运行 `node scripts/oma-native.cjs list`。审阅文件、驱动脚本和工具后运行 `node scripts/oma-native.cjs approve node <digest>`。每个配置单独批准。变更文件、配方、工具路径或运行器会使批准失效。外部工具本身需要独立管理。
3. 运行 `node scripts/oma-native.cjs run node`，或使用下面两条 MCP 请求。结果中的 receipt 对应 `work/checks/<receipt>/`。原始构建日志只保留在本机。

```json
{"action":"checkProfiles","project":"oma"}
{"action":"checkProject","project":"oma","spec":{"profile":"node"}}
```

| 配置 | 执行内容和依赖 |
| --- | --- |
| node | Node 24 的 test runner。模板实际检查 OMA 超时逻辑。 |
| typescript | 使用 work/ops-tools 下的 TypeScript 做类型检查，可选运行指定 TS 入口。 |
| python | tools.python 指向 Python，使用 work/ops-tools/python 下的 pytest。 |
| web | tools.browser 指向浏览器，Playwright 操作本地页面并截图，拦截外部请求。 |
| gradle | tools.javaHome、gradleJar、androidHome。执行离线 check。示例编译 Java 并检查 Android DEX。 |
| android | 另配经审阅的 Android 工程及离线依赖，可指定独立的 tools.gradleHome。执行 testDebugUnitTest 和 assembleDebug。 |
| flutter | tools.flutterRoot 指向已初始化的 SDK，可设 tools.gitDir 和预热的 tools.pubCache。离线获取依赖后执行 analyze 和 test。 |

示例依赖可以按需装到项目目录。

```powershell
npm.cmd install --prefix work/ops-tools --ignore-scripts --save-exact typescript@5.9.3 playwright-core@1.58.2
python -m pip install --target work/ops-tools/python pytest==8.4.2
```

## 版本和回退

`{"action":"versions","project":"oma"}` 对照本机文件与配置的 Git 提交，并返回 `deployment`。它区分进程加载版本、磁盘版本和验收时绑定的 Git 版本。只有启用此功能后启动的客户端会登记。启动旧代码的客户端需断开并重新连接 OMA。部署后源码变化会拦截新的工作流执行，已运行的调用不被强制中断。

在本机审阅并准备好可信的干净克隆、依赖及测试配置后才执行下列命令。该命令会以当前用户身份执行该克隆里的测试。它检查本地 Git 来源和完整提交号、核心代码一致性、测试结果及测试前后状态，再原子切换项目源码绑定。桌面路径加载和 Python 适配允许存在平台差异。运行时摘要覆盖项目源码和选定配置，外部 CLI、依赖包和账号配置不包括在内。

```powershell
node scripts/oma-release.cjs status
node scripts/oma-release.cjs promote "<trusted-clone>" <full-commit>
```

保留克隆目录。需要恢复上一次项目源码绑定时执行 `node scripts/oma-release.cjs restore`。该操作只恢复绑定，不覆盖桌面文件。发布工具不会推送 GitHub、改动公开分支或重启客户端。
