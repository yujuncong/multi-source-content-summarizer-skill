# 多来源内容蒸馏（Phase 2）设计规格

## 决策摘要

本阶段在已完成的统一证据层之上，交付第一方 TypeScript 的多来源蒸馏能力：用户从已完成的来源作业中显式选择一组版本，系统逐来源提炼、跨来源去重与保留冲突、进行引用复核和批评重写，并发布一份可追溯的 Obsidian 综合笔记与知识卡片。用户显式要求时，系统还可生成候选 Skill；候选只写入独立目录，绝不安装、替换或修改正在使用的 `SKILL.md`。

不安装或启用 mimeo、SkillOpt、Docling、WhisperX、VideoRAG 或其他第三方仓库。本阶段不增加 Python、CUDA、向量数据库、常驻模型服务、全网检索、来源扩展或后台轮询。

## 问题与约束

单来源作业在成功发布后会删除临时下载、转录、帧和检查点。因而集合功能不能在之后依赖临时缓存或重新下载原视频；也不能只从 Obsidian Markdown 反向解析，因为那会丢失结构化证据与可靠的版本关系。

为解决这一问题，单来源作业在其摘要已通过证据验证后，额外持久化一个受限 `SourceSnapshot`：来源描述、作业版本哈希、完整单来源 `SummaryResult`，以及该摘要实际引用到的 `EvidenceItem` 子集。快照中的文本只保留已获允许的短引文和定位信息；不保留原始媒体、完整转录、未引用帧、原始本地路径、凭据或签名 URL。快照写入 SQLite，独立于临时缓存的清理生命周期。

历史作业若没有合格快照，仍保持其已完成状态。用户选择 `fail-fast` 时，这类作业不能加入集合；选择默认 `continue-with-missing` 时，它可作为明确标注的缺失成员加入，但集合至少还必须有一个合格快照。用户可在 Phase 2 发布后创建同一来源的新版本作业来获得可蒸馏内容。此规则避免悄悄重下载或伪造证据。

## 范围

### 交付

- `ContentCollection`：显式来源作业选择、目标、失败策略、Obsidian 项目/标签与可选候选 Skill 名称。
- 可审计的幂等键：排序后的 `{jobId, sourceVersionHash, sourceSnapshotHash}`、标准化用户目标、蒸馏配置和提示词版本的 SHA-256。
- 每来源 `SourceDistillation`：核心主张、原则/决策规则、步骤/案例/反例、限制与不确定性、来源内矛盾；每项至少一个真实 `evidenceId`。
- 确定性的主题归一化与候选聚类；模型只能在候选簇内归并表达，不能自行扩大来源范围。
- 一致内容与冲突内容分开建模。冲突永远并列展示，不能由“出现次数较多”裁决为事实。
- 综合输出的引用复核、批评、定向重写和最终引用验证。
- 可重用的阶段缓存：来源版本未变时复用该来源蒸馏；集合输入未变时复用最终综合结果，不重复调用模型。
- Obsidian 综合报告和跨来源主题卡片，包含来源覆盖、冲突、缺失来源和引用位置。
- 显式请求的候选 Skill：`generated-skills/<slug>/SKILL.md`、三个参考文件与带文件哈希的 `manifest.json`。
- MCP 的创建、查询、列表和重试集合工具，以及同一 worker 进程中的可靠集合执行。

### 排除

- 自动搜寻、抓取或替换来源；集合只接受用户提供的已完成作业 ID。
- 对来源更新的自动轮询。用户创建新的来源版本作业后，可显式创建包含新版本的集合；旧集合仍是不可变、可审计的版本。
- Phase 3 的视觉检索和 Phase 4 的 Skill 评测/自动优化。
- 自动安装候选 Skill、自动提交候选 Skill 到 Git、自动推送远端。

## 数据模型和生命周期

```text
已完成来源作业
  -> SourceSnapshot（SQLite；仅摘要引用的证据）
  -> ContentCollection（固定来源快照版本）
  -> SourceDistillation 缓存（每来源）
  -> 聚类 / 一致与冲突
  -> 批评与定向重写
  -> 引用验证
  -> Obsidian 集合笔记、主题卡片、可选候选 Skill
```

`SourceSnapshot` 以 `jobId` 唯一，并包含 `snapshotHash`。它只在单来源摘要的每条引用都能解析为快照内真实证据时写入。集合创建时固定 `{jobId, versionHash, snapshotHash}`；对于默认策略中快照缺失的已完成作业，则固定 `{jobId, versionHash, snapshotHash: null, missingCode}`。后来同一来源创建了新作业，不会改变旧集合。

`ContentCollection` 采用独立状态机：`queued -> distilling -> synthesizing -> publishing -> completed`，以及 `failed`、`cancelled`。它拥有独立租约、重试、错误摘要、阶段检查点和发布回执，不能改变来源作业的状态或清理策略。默认失败策略是 `continue-with-missing`：可用来源继续处理，并在最终产物中列出缺失来源；`fail-fast` 则在任一来源不可用时终止集合。

集合缓存按不可变哈希存储：

- 来源蒸馏缓存键：`snapshotHash + normalizedGoal + distillationPromptVersion`；
- 综合缓存键：集合幂等键；
- 候选 Skill 缓存键：综合结果哈希 + 安全的 slug + 编译器版本。

缓存命中必须重新校验 JSON schema、证据 ID 集合和文件哈希；损坏或不匹配时仅失效本阶段并重新计算。

## 蒸馏与综合规则

`SourceDistiller` 使用当前已配置的 summary 模型（OpenAI-compatible Responses API），但采用独立的严格 JSON Schema 和提示词版本。模型输入只包含安全来源身份、摘要、允许的引用证据及用户目标；不能收到本地绝对路径、凭据、原始下载 URL 或未引用的原始媒体。

每个蒸馏项的 `evidenceIds` 至少有一个 ID，且必须属于该来源快照。证据来源为 `model-derived` 时，不能单独支撑“来源明确表达”的事实型主张。

跨来源层先用标准化主题键和令牌重叠构造候选簇，再请模型只在簇内决定“同义合并、独立补充、冲突或不确定”。这样模型没有机会把无关观点任意合并。排序分数同时考虑独立来源数量、原始证据来源、置信度、来源发布时间和冲突惩罚；频率不是正确性的替代指标。

批评阶段输出可操作的问题清单（无引用、来源单一、冲突被掩盖、措辞越过证据、遗漏限制），重写阶段只接收问题清单和已验证的综合草案。最终验证逐项检查所有结论和卡片引用，验证失败则不发布。

## 输出

集合 Obsidian 输出使用单来源适配器同等的路径、原子写入和内容完整性保障，并新建独立的 `Collections` 目录。它包含：集合元数据、固定来源版本表、完整总结、按主题的结论、并列冲突、来源覆盖统计、处理/缺失说明，以及主题卡片的双向链接。每个集合引用显示来源标题、来源作业版本和已有页面/块/时间范围/说话人/短引文；不暴露本地路径或认证信息。

只有在 `generateSkill` 为真时，Skill 编译器才会创建候选目录。`references/` 只写受限短引文、出处定位和规范 URL；不得复制受版权保护的全文。`manifest.json` 必须记录来源版本、输入/输出哈希、模型标识、提示词版本、证据覆盖率、验证状态和每个生成文件的 SHA-256。产物写入配置的输出根目录下，且必须通过真实路径、原子写入和哈希复核。

## 接口边界

- `SourceSnapshotRepository`：来源快照读写和严格的引用子集校验。
- `CollectionRepository`：集合、固定成员、阶段缓存、状态租约和回执。
- `SourceDistiller`：只负责单来源结构化提炼。
- `CollectionSynthesizer`：候选聚类、冲突建模、批评/重写、最终引用验证。
- `CollectionWorker`：获取租约、加载快照、复用/写入阶段缓存、发布、重试与恢复。
- `CollectionOutputAdapter`：Obsidian 集合笔记和卡片。
- `SkillCandidateWriter`：仅生成候选目录和 manifest。

单来源 `SummaryProvider`、连接器、媒体处理、现有 `JobWorker` 的来源状态机、飞书定时投递行为保持兼容。运行时新增的集合 worker 与现有 worker 共享进程入口，但有独立队列和失败状态。

## 安全、错误与验收

- 任何集合成员必须存在、为 `completed`，且由调用者显式提供；`fail-fast` 要求全部拥有被验证的快照，`continue-with-missing` 仅允许快照缺失成员以公开失败码记录，并且必须至少有一个可用快照。否则返回 `COLLECTION_SOURCE_MISSING`、`COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE` 或 `COLLECTION_NO_USABLE_SOURCES`。
- 所有模型输出、缓存和 MCP 输入均由 Zod 严格校验；未知字段、错误的 UUID、失效的证据 ID、跨来源证据 ID 或无证据结论一律拒绝。
- `continue-with-missing` 只能记录可公开的失败码与来源 ID，不泄露原始错误、路径或凭据；`fail-fast` 不发布部分结果。
- 候选 Skill 的目标目录、slug、引用文本和 manifest 都进行边界/哈希检查；它不能写入技能安装目录或现有活动 Skill。
- 单元测试覆盖快照裁剪、幂等键、缓存、租约、状态恢复、引用验证、同义合并和冲突保留；集成测试覆盖从两个来源快照到 Obsidian 输出和可选候选 Skill；安全测试覆盖路径穿越、跨来源引用、篡改缓存和恶意模型输出。
- 所有现有测试、构建、技能校验和 Phase 2 端到端测试通过后，才在整个项目阶段完结时发起 GitHub 发布流程。
