# dsh-flash1214-compact

> ⚠️ **提醒：省钱效果尚未验证，暂不推荐日常使用。**
> 本插件**没有做过开关对照实测**，不能证明它能省多少 token；每步提醒和压缩本身也会增加开销。现在开源出来只是分享思路与代码，是否启用请自行评估。

独立省 token 插件（DeepSeek Harness），为 **DeepSeek Flash 1214** 设计：默认只对 `deepseek-flash` 生效，可解除模型限制。它不依赖、也不修改其他插件。

## 做什么

- **每步可压，AI 决定**：工具 `flash1214_compact(summary, memory)` 每完成一步都可以调用（不必等整个任务结束），把较早的上下文替换成一段交接摘要（原事件仍留在会话日志中），让下一步更专注。什么时候压、强调什么由 AI 决定。
- **频率适中**：每完成一步提醒一次评估；默认压缩后的下一步不提醒（`minStepsBetweenCompactions`，默认 2），但上下文接近 25% 软目标时仍会提醒——别太频繁，也别等太满。换阶段、旧细节不再需要、接近 25% 时最合适。
- **完成兜底**：回合结束前，若还有未压缩的工具工作，提醒 AI 先压缩再收尾；同一份工作只提醒一次。
- **长期记忆 md（每会话一份）**：条目带重要等级，写作 `## [10] 标题` / `## [3] 标题`（1–10，10=绝对不能遗忘，1=几乎可忽略）；**0 级=直接遗忘，必须从 md 删除、不写入**。每次压缩前先调用 `flash1214_memory` 读整份 md，审核整个 md：删掉过远/不重要的条目、更新等级、补充重要记忆，再把重写后的整份 md 传给 `flash1214_compact` 的 `memory` 参数。**summary 不复述 md 里已有的条目**，避免重复把上下文和文件撑大；md 有大小上限（`maxMemoryChars`，默认 8000 字符），超了要先清理。
- **固定任务路线区块**：md 必须包含 `## [10] 任务路线`，写清「已完成」（每一步一条简短记录：`step N：这一步做了什么`）、「下一步」、「未来计划」（后面要做什么、还有什么待办）；每次压缩都要更新该区块，旧步骤的简短记录保留。需要某一步的细节时，可以回顾旧版数据。
- **旧版 md 自动备份**：每次全量重写长期记忆前，插件先把旧版备份到 `<dataDir>/memory-history/<会话id>/step-NNNN-<时间>.md`，可用 `flash1214_memory({ history: "list" })` 列出旧版、`flash1214_memory({ history: "文件名" })` 读某份旧版。
- **25% 是软目标**：只用于提醒与说明，不是硬上限；任务大时可以超过。
- **会话开关**：`/flash1214 on | off | status`；关闭不删除已有记忆与记录。
- **模型限制可解除**：默认只对 1214（`deepseek-flash`）生效；`restrictModels: false` 放开到其他模型。

## 安装（其他 DSH 用户 / agent）

需要 DeepSeek Harness（版本支持见下）。

1. 克隆本仓库（或下载 Release 里的 `.tgz`）：
   ```bash
   git clone https://github.com/MIOM-2025/dsh-flash1214-compact.git
   ```
2. 把包加进你的 DSH profile（`web` 是 profile 名，按实际替换）：
   ```bash
   dsh plugin --profile web add ./dsh-flash1214-compact
   # 也可以先生成 tgz 再安装：cd dsh-flash1214-compact && npm pack
   # dsh plugin --profile web add ./dsh-flash1214-compact-0.1.3.tgz
   ```
   或者不 clone，一条命令直接装 Release 里的 tgz（需要 pnpm）：
   ```bash
   dsh plugin --profile web add https://github.com/MIOM-2025/dsh-flash1214-compact/releases/download/v0.1.3/dsh-flash1214-compact-0.1.3.tgz
   ```
3. 重启 DSH 后生效。

安装后默认只对 `deepseek-flash` 生效；其他模型需要在 profile 补丁里设 `restrictModels: false`（见下）。本插件是独立包，不依赖也不修改其他插件；卸载后不会删除已生成的长期记忆 md。

也可以在 Plugin Manager 里用 `install_bundle`，把包目录作为 target 安装。

## 版本支持

| DSH 版本 | 状态 | 说明 |
| --- | --- | --- |
| 0.2.2-rc.1 | 实测通过 | 虚拟 DSH 实机跑过：压缩成功并写入长期记忆 md、每步/结束提醒、`/flash1214 on|off|status`。 |
| 0.2.0-rc.2 | 兼容（简化版；包级测试通过，未实机跑） | 该版本没有 `tools.register` 的 `when` 选项，pre-step / 工具条件里也没有 `modelSelection`。因此**旧版不做模型识别、不做工具隐藏**：不按模型限制（视为允许），工具始终显示（会话开关仍在工具执行时生效）。压缩、长期记忆、每步/结束提醒、`/flash1214` 命令可用。集成测试已用官方 0.2.0-rc.2 的 `dsh-llm` / `dsh-tools` / `dsh-compaction` 包跑通。 |
| 其他版本 | 未验证 | 接口可能有差异，未做保障。 |

## 配置（profile 补丁里 `id: flash1214-compact` 的 `config`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 全局开关；关闭后不干预任何会话（数据保留） |
| `restrictModels` | `true` | 默认只对 `models` 中的模型生效；`false` 解除模型限制 |
| `models` | `['deepseek-flash']` | 受限模型：`model`、`provider/model` 或带 `*` 的模式 |
| `thresholdRatio` | `0.25` | 上下文占用软目标（0–1），只用于提醒 |
| `remindEveryStep` | `true` | 每步后督促 AI 评估压缩 |
| `remindOnTurnEnd` | `true` | 回合结束前督促压缩未压缩的工作 |
| `maxSummaryChars` | `12000` | 单次摘要最大字符数 |
| `minStepsBetweenCompactions` | `2` | 两次压缩至少间隔的步数；压缩后的下一步不提醒，接近软目标时仍提醒 |
| `maxMemoryChars` | `8000` | 长期记忆 md 最大字符数；超过时要求先清理再写 |
| `dataDir` | `''` | 状态与记忆目录；留空用 `<DSH_HOME 或 ~/.dsh>/flash1214-compact` |

示例：

```yaml
- id: flash1214-compact
  name: dsh-flash1214-compact
  config:
    restrictModels: false          # 解除模型限制
    thresholdRatio: 0.25
```

## 数据文件

- 长期记忆：`<dataDir>/memory/<会话id>.md`（首次压缩时创建；之后每次压缩由 AI 读整份 md 并重写：条目 `## [1-10] 标题`，0 级删除不写入；必须含 `## [10] 任务路线` 区块）
- 旧版长期记忆：`<dataDir>/memory-history/<会话id>/step-NNNN-<时间>.md`（每次全量重写前自动备份旧版，可用 `flash1214_memory` 的 `history` 参数回顾）
- 会话状态：`<dataDir>/sessions/<会话id>.json`（`enabled`、回合计去重键、`lastCompactStep` 等）
- 默认 `<dataDir>` = `<DSH_HOME 或 ~/.dsh>/flash1214-compact`

## 工作方式与边界

- 不删改会话日志中的旧事件：压缩只是追加一条 `user/message`（带 `surfaceOp: replace`）替换旧区间，所以会话仍可回放、分叉。
- 每份摘要冻结：后续压缩从上一份摘要之后开始，不重写更早的前缀，尽量少打断前缀缓存。
- 工具调用与结果必须成对：用宿主的 `toolPairingBalancedBefore/After` 校验边界，只压缩安全的较早区间。
- 保留最新的助手消息及其之后的当前步骤内容，不压缩正在执行的步骤。
- 若宿主提供 `tokenMeter`：压缩前校验摘要估算 token 小于被压缩范围，过大则拒绝；并据此显示上下文占用。
- 模型判断依据本步骤的 `modelSelection`（provider/model）。官方说明 API 调用方式不变、模型统一切到 1214，所以模型名里通常没有 1214。
- 缺少 `tokenMeter` 时仍可压缩，只是不显示占用比例、25% 仍作为文字提醒。
- 长期记忆 md 的格式由插件校验：禁止 `[0]` 级条目、每个 `##`/`###` 标题必须形如 `## [1-10] 标题`、必须包含 `## [10] 任务路线` 区块（已完成/下一步/未来计划三项要素）、长度不超过 `maxMemoryChars`；条目取舍与等级高低由 AI 判断。summary 是否与 md 重复由 AI 自主遵守提示，插件不做语义查重。

## 开发

```bash
npm test
```

- 单测（`test/core.test.mjs`）覆盖 `lib/core.js` 的纯逻辑：选项、模型匹配、压缩区间选择、摘要/记忆格式与等级校验、任务路线区块校验（已完成/下一步/未来计划）、旧版记忆文件名、频率控制（`shouldRemindStep`）、命令解析、工作统计（排除插件提醒与宿主注入上下文、排除触发压缩的助手消息）。
- 集成测试（`test/integration.mjs`）用假会话直接驱动 `lib/index.js`：工具压缩后旧消息被替换且摘要保留、`flash1214_memory` 读整份 md 与 `history` 查阅旧版、`memory` 全量重写并校验 `[0]` 级被拒、重写前自动备份旧版 md、压缩后回合结束不再重复提醒、新工作只提醒一次、第二次压缩不改写第一份检查点、`/flash1214 off|on` 与数据保留、重载后状态保持、模型限制可解开、旧版风格（无 modelSelection）仍可用。它需要能解析 `@deepseek-ai` 包的环境（装好本插件的 DSH profile 的 `node_modules`，或用指向 DSH home `node_modules` 的符号链接）：
  ```bash
  node test/integration.mjs
  ```

## 关于省钱（如实说明）

- **未验证**：没有开/关对照实测，不能声称省了多少 token。
- **可能抵消省钱的因素**：每步提醒本身占 token；摘要本身占 token；压缩会改写历史，可能让前缀缓存失效；压缩后模型可能重读文件或重复探索。
- **什么情况下更可能有用**：长会话、阶段很多、旧细节确实不再需要的任务；AI 自己判断值得压缩时再调 `flash1214_compact`。
- **怎么自己判断**：用 `/flash1214 off` 与开启各跑同类任务，对比累计用量后再决定。

## 已知限制

- **省钱效果未验证**，暂不推荐日常使用。
- 摘要由 AI 撰写；插件只检查非空、长度，以及在 `tokenMeter` 可用时估算的新摘要是否小于被替换范围（否则拒绝并提示写短）。
- 没有 tokenMeter 时不显示上下文占用比例；25% 仍作为文字软目标。
- 每会话记忆 md 按会话 id 存放在 `dataDir/memory/`，会话之间不共享；跨会话共享需要后续扩展。
- 首轮压缩至少需要一条“较早的助手消息之前”的消息；刚压缩完要等下一步再压缩。
- 默认模型匹配为 `deepseek-flash`（官方说明 API 模型名不含 1214）；换模型/渠道时改 `models` 或设 `restrictModels: false`。
