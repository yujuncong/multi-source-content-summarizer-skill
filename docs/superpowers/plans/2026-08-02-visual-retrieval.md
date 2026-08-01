# 视觉内容检索（Phase 3）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为当前视频作业提供可触发、可引用、可清理的画面检索，不引入 VideoRAG、向量数据库或持续化视觉索引。

**Architecture:** 维持现有 `acquire -> transcribe -> analyze -> summarize` 状态机。摘要阶段在内存中以已有 `EvidenceBundle`、关键帧、OCR 和转录构建确定性 `VisualIndex`，只将结果帧和对应视觉证据交给摘要 Provider；既有 evidence-ID 校验、Obsidian 发布和缓存清理保持不变。

**Tech Stack:** Node.js 22、TypeScript 5.9、Zod、Vitest、OpenAI-compatible SummaryProvider、现有 SQLite 与 Obsidian 输出。

## 全局约束

- 不安装或启用 VideoRAG、Python、CUDA、图/向量数据库、embedding 模型或常驻服务。
- 索引仅在一次 `summarize` 调用中存在；重试从帧和转录检查点确定性重建。
- `disabled` 不增加视觉检索工作；普通截图仍按既有流程处理。
- `required` 和 `screenshots.policy: none` 必须被输入校验拒绝；无授权可用帧时返回 `VISUAL_RETRIEVAL_UNAVAILABLE`。
- 只使用当前作业已有证据；不得泄露路径、凭据、URL 或其他作业证据。
- 最终视觉结论继续由现有 `EvidenceItem.id` 校验；只保留最终实际引用的截图。

---

### Task 1：请求与配置边界

**Files:**

- Modify: `multi-source-content-summarizer-skill/src/domain/contracts.ts`
- Modify: `multi-source-content-summarizer-skill/src/config/schema.ts`
- Modify: `multi-source-content-summarizer-skill/src/mcp/tools.ts`
- Test: `multi-source-content-summarizer-skill/tests/config/load.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/mcp/tools.test.ts`

**Interfaces:**

```ts
export type VisualRetrievalMode = "disabled" | "auto" | "required";
export interface VisualRetrievalRequest { mode: VisualRetrievalMode; query?: string; }
export interface JobRequest {
  summaryInstructions: string;
  obsidian: { project: string; tags: string[] };
  screenshots: { policy: "none" | "key" | "dense"; maxCount: number };
  visualRetrieval?: VisualRetrievalRequest;
  sourceVersionHint?: string;
}
```

- [ ] **Step 1: Write failing tests for defaults and contradictory input**

```ts
it("defaults visual retrieval to bounded auto mode", () => {
  expect(parseConfig(fixture()).processing.visualRetrieval).toMatchObject({
    autoEnabled: true, maxEntries: 200, maxResults: 12,
  });
});

it("rejects required visual retrieval when screenshots are disabled", async () => {
  await expect(createJob({
    screenshots: { policy: "none", maxCount: 0 },
    visualRetrieval: { mode: "required", query: "find the chart" },
  })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});
```

- [ ] **Step 2: Verify the tests fail**

Run: `npm.cmd test -- tests/config/load.test.ts tests/mcp/tools.test.ts`

Expected: FAIL because config and MCP do not know visual retrieval.

- [ ] **Step 3: Implement strict schemas**

Add a strict `processing.visualRetrieval` Zod object with `autoEnabled`, `maxEntries`, `maxResults`, and bounded `intentTerms`. Default to `true`, `200`, `12`, and a built-in Chinese/English term list. Require `maxResults <= maxEntries`; bound `query` to 2,000 characters; reject `required` plus screenshot policy `none` in the MCP request schema.

- [ ] **Step 4: Verify and commit**

Run: `npm.cmd test -- tests/config/load.test.ts tests/mcp/tools.test.ts; npm.cmd run build`

Expected: PASS.

```powershell
git add -- multi-source-content-summarizer-skill/src/domain/contracts.ts multi-source-content-summarizer-skill/src/config/schema.ts multi-source-content-summarizer-skill/src/mcp/tools.ts multi-source-content-summarizer-skill/tests/config/load.test.ts multi-source-content-summarizer-skill/tests/mcp/tools.test.ts
git commit -m "feat: configure visual retrieval requests"
```

### Task 2：内存视觉索引与安全检索

**Files:**

- Create: `multi-source-content-summarizer-skill/src/visual/retrieval.ts`
- Test: `multi-source-content-summarizer-skill/tests/visual/retrieval.test.ts`

**Interfaces:**

```ts
export interface VisualSearchResult {
  timestampMs: number;
  evidenceIds: string[];
  score: number;
}
export function shouldRunVisualRetrieval(input: VisualRetrievalInput): VisualRetrievalDecision;
export function buildVisualIndex(input: VisualIndexInput): VisualIndexEntry[];
export function searchVisualIndex(index: readonly VisualIndexEntry[], query: string, maxResults: number): VisualSearchResult[];
export function selectVisualEvidence(input: VisualSelectionInput): { frames: FrameEvidence[]; evidence: EvidenceBundle };
```

- [ ] **Step 1: Write failing pure-function tests**

```ts
it("runs auto only for an authorized video with visual intent and usable frames", () => {
  expect(shouldRunVisualRetrieval(fixture({ mode: "auto", instruction: "解释界面操作步骤" }))).toEqual({ run: true });
  expect(shouldRunVisualRetrieval(fixture({ mode: "auto", instruction: "总结访谈" }))).toEqual({ run: false, reason: "VISUAL_RETRIEVAL_NOT_REQUESTED" });
});

it("ranks OCR and neighboring transcript matches stably and deduplicates a scene", () => {
  expect(searchVisualIndex(buildVisualIndex(indexInput()), "export chart", 2).map((item) => item.timestampMs)).toEqual([12_000, 44_000]);
});

it("rejects evidence ids that do not belong to the current bundle", () => {
  expect(() => selectVisualEvidence(selectionWithForeignEvidence())).toThrow(/visual evidence/i);
});
```

- [ ] **Step 2: Verify the test fails**

Run: `npm.cmd test -- tests/visual/retrieval.test.ts`

Expected: FAIL because the visual module does not exist.

- [ ] **Step 3: Implement the deterministic index**

Use only `frame` and `ocr` evidence sharing a media timestamp; retain a bounded neighboring transcript excerpt. Normalize Latin terms case-insensitively and bounded CJK unigrams/bigrams. Score OCR hits, transcript hits and query overlap; sort by score descending, timestamp ascending, then evidence ID. Cap entries before scoring, retain all nonvisual evidence, retain only selected visual evidence, and reject unknown IDs. Add one safe processing note for either auto skip or successful retrieval.

- [ ] **Step 4: Verify and commit**

Run: `npm.cmd test -- tests/visual/retrieval.test.ts; npm.cmd run build`

Expected: PASS with no path field in index entries.

```powershell
git add -- multi-source-content-summarizer-skill/src/visual/retrieval.ts multi-source-content-summarizer-skill/tests/visual/retrieval.test.ts
git commit -m "feat: add bounded visual evidence retrieval"
```

### Task 3：摘要管道和重试集成

**Files:**

- Modify: `multi-source-content-summarizer-skill/src/runtime/default.ts`
- Modify: `multi-source-content-summarizer-skill/src/jobs/worker.ts`
- Test: `multi-source-content-summarizer-skill/tests/runtime/default.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/jobs/worker.test.ts`

**Interfaces:**

The existing `SummaryProvider.summarize` signature remains unchanged. Runtime calls `selectVisualEvidence` after `buildEvidenceBundle`, then passes its bounded `frames` and `evidence` to the provider and returns the same `SummaryPipelineResult` shape. No new job state or registered artifact is added.

- [ ] **Step 1: Write failing runtime and recovery tests**

```ts
it("passes only retrieved visual evidence to a required visual summary", async () => {
  const runtime = await fixtureRuntime({ visualRetrieval: { mode: "required", query: "find export chart" } });
  await runOne(runtime);
  expect(summaryInput.frames.map((frame) => frame.timestampMs)).toEqual([12_000]);
  expect(summaryInput.evidence!.items.every((item) => item.kind !== "frame" || item.locator.type !== "media" || item.locator.startMs === 12_000)).toBe(true);
});

it("rebuilds after summary retry without a visual-index artifact", async () => {
  const value = fixtureWithSummaryCrash();
  await expect(value.first.runOnce(signal)).rejects.toMatchObject({ code: "SIMULATED_CRASH" });
  await value.retryAndRun();
  expect(value.repository.listArtifacts(value.job.id).map((item) => item.kind)).not.toContain("visual_index");
});
```

- [ ] **Step 2: Verify the tests fail**

Run: `npm.cmd test -- tests/runtime/default.test.ts tests/jobs/worker.test.ts`

Expected: FAIL because runtime forwards every visual evidence item.

- [ ] **Step 3: Implement pre-summary retrieval**

```ts
const evidence = await buildEvidenceBundle({ source, acquired, transcript, frames, signal, ...ocr });
const visual = selectVisualEvidence({ request, source, frames, transcript, evidence, config: config.processing.visualRetrieval });
return {
  summary: await provider.summarize({ source, transcript, frames: visual.frames, evidence: visual.evidence, ...(sourceText ? { sourceText } : {}), instructions: request.summaryInstructions, signal }),
  evidence: visual.evidence,
  ...(sourceText ? { sourceText } : {}),
};
```

Return `VISUAL_RETRIEVAL_UNAVAILABLE` for required mode without authorized usable frames. Preserve old nonvisual behavior when request omits visual retrieval or auto skips. Do not write a visual-index file; retry rebuilds it from the existing frames/transcript checkpoints.

- [ ] **Step 4: Verify and commit**

Run: `npm.cmd test -- tests/runtime/default.test.ts tests/jobs/worker.test.ts tests/e2e/local-video.test.ts; npm.cmd run build`

Expected: PASS.

```powershell
git add -- multi-source-content-summarizer-skill/src/runtime/default.ts multi-source-content-summarizer-skill/src/jobs/worker.ts multi-source-content-summarizer-skill/tests/runtime/default.test.ts multi-source-content-summarizer-skill/tests/jobs/worker.test.ts
git commit -m "feat: retrieve visual evidence before summarization"
```

### Task 4：诊断、文档与发布门槛

**Files:**

- Modify: `multi-source-content-summarizer-skill/src/cli/doctor.ts`
- Modify: `multi-source-content-summarizer-skill/tests/cli/doctor.test.ts`
- Modify: `multi-source-content-summarizer-skill/README.md`
- Modify: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/SKILL.md`

- [ ] **Step 1: Write a failing doctor test**

```ts
it("reports bounded visual retrieval without requiring a VideoRAG service", async () => {
  const report = await runDoctor(configWithVisualRetrieval(), fakeProbes);
  expect(report).toContainEqual(expect.objectContaining({ capability: "processing:visual-retrieval", status: "available" }));
});
```

- [ ] **Step 2: Verify the test fails, then implement the diagnostic**

Run: `npm.cmd test -- tests/cli/doctor.test.ts`

Expected: FAIL because Doctor does not report visual retrieval.

Add a fixed Doctor entry that reports the bounded in-memory capability and its configured maximum, not a remote service. Document `disabled`/`auto`/`required`, visual-intent triggering, evidence citations, no persistent index, and no VideoRAG installation.

- [ ] **Step 3: Run release verification and commit**

Run: `npm.cmd run build; npm.cmd run validate:skill; npm.cmd test; npm.cmd run test:e2e; git diff --check`

Expected: all commands exit 0; no whitespace errors.

```powershell
git add -- multi-source-content-summarizer-skill/src/cli/doctor.ts multi-source-content-summarizer-skill/tests/cli/doctor.test.ts multi-source-content-summarizer-skill/README.md multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/SKILL.md
git commit -m "docs: explain bounded visual retrieval"
```

## Plan self-review

- Tasks 1–3 cover the approved request, trigger, bounded index, evidence, retry and cleanup design; Task 4 covers diagnostics, operator documentation and release checks.
- No task introduces an undefined provider, unbounded persistence, a third-party install, or historical media download.
- `VisualRetrievalMode` and `VisualRetrievalRequest` are defined before MCP/runtime use; `selectVisualEvidence` returns existing `FrameEvidence[]` and `EvidenceBundle` types accepted by `SummaryProvider`.
