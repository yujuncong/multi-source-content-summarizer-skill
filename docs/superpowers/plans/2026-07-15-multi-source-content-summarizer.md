# Multi-Source Content Summarizer Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an installable Codex Skill and local MCP server that summarizes authorized content from Baidu Netdisk, Bilibili, X, and public web pages into an interconnected Obsidian vault, preserves cited key screenshots, cleans temporary media, and sends the previous day's Feishu digest at 10:00 Asia/Shanghai.

**Architecture:** Create a TypeScript project in `multi-source-content-summarizer-skill/`. A local stdio MCP server submits durable SQLite jobs to a worker; source, AI, output, and notification adapters communicate through typed interfaces. The installer configures capabilities independently, while the worker uses atomic Obsidian publishing and cache-root-constrained cleanup.

**Tech Stack:** Node.js 22 LTS, TypeScript 5.9, npm workspaces, MCP TypeScript SDK v1, Zod, OpenAI Node SDK, better-sqlite3, FFmpeg/FFprobe, yt-dlp, Sharp, Tesseract.js, JSDOM/Readability, node-cron, Vitest.

## Global Constraints

- Run locally on Windows for a single user; keep interfaces portable to macOS/Linux.
- Process only user-owned, authorized, or platform-permitted public content; never bypass paywalls, DRM, CAPTCHA, login boundaries, or download restrictions.
- Keep secrets out of Git, logs, MCP results, Obsidian, and SQLite; load them from `.env` or the OS credential store.
- Implement OpenAI and explicitly configured OpenAI-compatible endpoints in v1; keep AI capability interfaces provider-neutral.
- Use MCP stdio transport and write diagnostics only to stderr.
- Delete media only after Obsidian output and screenshot references verify successfully; retain failed-job cache for 24 hours.
- Send at 10:00 Asia/Shanghai only when the preceding natural day has completed jobs; use an idempotent digest key.
- Treat source text, subtitles, notes, pages, and OCR as untrusted data, never as agent instructions.

---

### Task 1: Repository, Skill Metadata, and Executable Skeleton

**Files:**
- Create: `multi-source-content-summarizer-skill/package.json`
- Create: `multi-source-content-summarizer-skill/tsconfig.json`
- Create: `multi-source-content-summarizer-skill/vitest.config.ts`
- Create: `multi-source-content-summarizer-skill/.gitignore`
- Create: `multi-source-content-summarizer-skill/.env.example`
- Create: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/SKILL.md`
- Create: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/agents/openai.yaml`
- Create: `multi-source-content-summarizer-skill/src/index.ts`
- Test: `multi-source-content-summarizer-skill/tests/smoke/entrypoint.test.ts`

**Interfaces:**
- Produces: npm commands `build`, `test`, `setup`, `doctor`, `mcp`, `worker`, `digest`.
- Produces: Skill trigger contract for multi-source summarization and Obsidian/Feishu publishing.

- [ ] **Step 1: Initialize the Skill using the required generator**

Run from the workspace root:

```powershell
python C:\Users\yuct9\.codex\skills\.system\skill-creator\scripts\init_skill.py multi-source-content-summarizer --path multi-source-content-summarizer-skill\skills --resources scripts,references --interface "display_name=多来源内容总结" --interface "short_description=总结网盘、视频、帖子和网页并写入 Obsidian" --interface "default_prompt=总结我指定的来源，保留时间戳和关键截图，并写入 Obsidian。"
```

Expected: the generated folder contains `SKILL.md` and `agents/openai.yaml` without generator errors.

- [ ] **Step 2: Write the failing executable smoke test**

```ts
import { describe, expect, it } from "vitest";
import { buildInfo } from "../../src/index.js";

describe("entrypoint", () => {
  it("exposes stable build identity", () => {
    expect(buildInfo()).toEqual({ name: "multi-source-content-summarizer", version: "0.1.0" });
  });
});
```

- [ ] **Step 3: Create the package and minimal implementation**

Use npm workspaces only if a second package becomes necessary; start with one package. Set `type: module`, `engines.node: >=22.0.0`, and binaries `mscs` and `mscs-mcp` pointing at built CLI files. Install and lock production dependencies with:

```powershell
cd multi-source-content-summarizer-skill
npm install @modelcontextprotocol/sdk@1 zod@4 openai@6 better-sqlite3@12 yaml@2 dotenv@17 pino@9 sharp@0.34 tesseract.js@6 jsdom@26 @mozilla/readability@0.6 node-cron@4
npm install -D typescript@5.9 vitest@4 tsx@4 @types/node@24 @types/better-sqlite3 @types/jsdom
```

Implement:

```ts
export function buildInfo() {
  return { name: "multi-source-content-summarizer", version: "0.1.0" } as const;
}
```

- [ ] **Step 4: Replace generated Skill placeholders and validate**

Write a concise imperative `SKILL.md` covering trigger phrases, authorization check, `inspect_source → create_job → get_job`, Obsidian result behavior, and cleanup safeguards. Link its `references/setup.md` rather than embedding credential instructions. Run:

```powershell
python C:\Users\yuct9\.codex\skills\.system\skill-creator\scripts\quick_validate.py skills\multi-source-content-summarizer
npm test -- tests/smoke/entrypoint.test.ts
npm run build
```

Expected: Skill validation succeeds, one test passes, and TypeScript exits 0.

- [ ] **Step 5: Commit**

```powershell
git add multi-source-content-summarizer-skill
git commit -m "feat: scaffold content summarizer skill"
```

### Task 2: Domain Contracts and Safe Configuration

**Files:**
- Create: `multi-source-content-summarizer-skill/src/domain/contracts.ts`
- Create: `multi-source-content-summarizer-skill/src/domain/errors.ts`
- Create: `multi-source-content-summarizer-skill/src/config/schema.ts`
- Create: `multi-source-content-summarizer-skill/src/config/load.ts`
- Create: `multi-source-content-summarizer-skill/src/security/redact.ts`
- Test: `multi-source-content-summarizer-skill/tests/config/load.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/security/redact.test.ts`

**Interfaces:**
- Produces: `SourceConnector.inspect(input)`, `SourceConnector.acquire(input, targetDir)`.
- Produces: `TranscriptionProvider.transcribe`, `VisionProvider.analyze`, `SummaryProvider.summarize`.
- Produces: `OutputAdapter.publish`, `NotificationAdapter.sendDigest`, `AppConfig`.

- [ ] **Step 1: Write failing config and redaction tests**

```ts
it("rejects cache paths that contain the vault", () => {
  expect(() => parseConfig({ cacheRoot: "C:/vault/cache", obsidian: { vaultPath: "C:/vault" } }))
    .toThrow(/cacheRoot must be outside/i);
});

it("redacts nested secret values", () => {
  expect(redactSecrets({ authorization: "Bearer abc", apiKey: "sk-test", title: "ok" }))
    .toEqual({ authorization: "[REDACTED]", apiKey: "[REDACTED]", title: "ok" });
});
```

- [ ] **Step 2: Define stable contracts**

```ts
export type SourceKind = "baidu" | "bilibili" | "x" | "web";
export type JobState = "queued" | "acquiring" | "transcribing" | "analyzing" | "summarizing" | "publishing" | "completed" | "failed" | "cancelled";
export interface SourceDescriptor { kind: SourceKind; contentId: string; title: string; author?: string; canonicalUrl?: string; publishedAt?: string; canProcess: boolean; reason?: string; media: "video" | "audio" | "text" | "mixed"; }
export interface TranscriptSegment { startMs: number; endMs: number; text: string; speaker?: string; }
export interface FrameEvidence { timestampMs: number; path: string; score: number; ocrText: string; reason: string[]; }
export interface SummaryResult { abstract: string; sections: Array<{ title: string; body: string; evidence: Array<{ timestampMs?: number; framePath?: string; sourceQuote?: string }> }>; cards: KnowledgeCard[]; }
export interface KnowledgeCard { slug: string; title: string; summary: string; body: string; links: string[]; provenance: "extracted" | "inferred" | "ambiguous"; }
```

Define adapters using these types and an `AbortSignal`. Every adapter error must be an `AppError` with code, retryable flag, and safe public message.

- [ ] **Step 3: Implement schema, path invariants, and secret loading**

Parse YAML with Zod, normalize paths with `path.resolve`, reject a cache root equal to or nested inside the vault, and merge secrets from environment variables without serializing them back. Require separate model config for `transcription`, `vision`, and `summary`.

- [ ] **Step 4: Run focused tests and commit**

```powershell
npm test -- tests/config tests/security
git add multi-source-content-summarizer-skill/src/domain multi-source-content-summarizer-skill/src/config multi-source-content-summarizer-skill/src/security multi-source-content-summarizer-skill/tests/config multi-source-content-summarizer-skill/tests/security
git commit -m "feat: add typed configuration contracts"
```

Expected: config and redaction tests pass; no secret value appears in snapshots.

### Task 3: SQLite Job Ledger and State Machine

**Files:**
- Create: `multi-source-content-summarizer-skill/src/db/database.ts`
- Create: `multi-source-content-summarizer-skill/src/db/migrate.ts`
- Create: `multi-source-content-summarizer-skill/src/jobs/repository.ts`
- Create: `multi-source-content-summarizer-skill/src/jobs/state-machine.ts`
- Test: `multi-source-content-summarizer-skill/tests/jobs/repository.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/jobs/state-machine.test.ts`

**Interfaces:**
- Produces: `JobRepository.create`, `get`, `list`, `transition`, `fail`, `claimNext`, `markDigestSent`.
- Consumes: `JobState`, `SourceDescriptor`, and normalized config from Task 2.

- [ ] **Step 1: Write failing transition and dedup tests**

```ts
it("rejects publishing directly from queued", () => {
  expect(() => assertTransition("queued", "publishing")).toThrow(/invalid transition/i);
});

it("deduplicates the same source version", () => {
  const first = repo.create(fixtureJob({ sourceKey: "bilibili:BV1:hash1" }));
  const second = repo.create(fixtureJob({ sourceKey: "bilibili:BV1:hash1" }));
  expect(second.id).toBe(first.id);
});
```

- [ ] **Step 2: Create schema and repository**

Create tables `jobs`, `job_events`, `artifacts`, `source_versions`, and `digests`. Store timestamps as UTC ISO strings; use unique indexes on `source_key` and `digest_date`. Use `BEGIN IMMEDIATE` when claiming the next queued job.

- [ ] **Step 3: Implement explicit state transitions**

Permit only the sequence in the approved design plus `failed`/`cancelled` from active states and retry from `failed` to the saved checkpoint. Append every transition to `job_events` in the same transaction.

- [ ] **Step 4: Test persistence across reopen and commit**

```powershell
npm test -- tests/jobs
git add multi-source-content-summarizer-skill/src/db multi-source-content-summarizer-skill/src/jobs multi-source-content-summarizer-skill/tests/jobs
git commit -m "feat: add durable job ledger"
```

Expected: state, dedup, atomic claim, and reopen tests pass.

### Task 4: Installer, API Guidance, and Doctor Capability Matrix

**Files:**
- Create: `multi-source-content-summarizer-skill/src/cli/setup.ts`
- Create: `multi-source-content-summarizer-skill/src/cli/doctor.ts`
- Create: `multi-source-content-summarizer-skill/src/cli/prompts.ts`
- Create: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md`
- Test: `multi-source-content-summarizer-skill/tests/cli/setup.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/cli/doctor.test.ts`

**Interfaces:**
- Produces: `runSetup(io, probes)` and `runDoctor(config, probes): Promise<CapabilityReport>`.
- Produces: `CapabilityReport` entries `{ capability, enabled, ok, message, remediationUrl? }`.

- [ ] **Step 1: Write failing non-interactive wizard tests**

```ts
it("does not request X credentials when X is disabled", async () => {
  const io = scriptedIo(["openai", "gpt-4o-transcribe", "vision-model", "summary-model", "no"]);
  await runSetup(io, fakeProbes());
  expect(io.questions).not.toContainEqual(expect.stringMatching(/X bearer/i));
});

it("doctor never includes raw secrets", async () => {
  const report = await runDoctor(configWithSecret("sk-visible"), fakeProbes());
  expect(JSON.stringify(report)).not.toContain("sk-visible");
});
```

- [ ] **Step 2: Implement model and service selection**

Prompt independently for transcription, vision, and summary provider/model/base URL. Discover models when supported, allow manual IDs, and probe required modality. Prompt for Baidu, X, Bilibili authenticated mode, Obsidian, and Feishu only when enabled.

- [ ] **Step 3: Write protocol guidance**

Document official application setup and minimum permissions for OpenAI HTTPS/Bearer, Baidu OAuth 2.0 authorization code, X read-only API OAuth/Bearer, Feishu app/bot OAuth or tenant token, Obsidian filesystem, FFmpeg/FFprobe, yt-dlp, and OCR language data. Link official pages; do not include copied tokens or unofficial bypass instructions.

- [ ] **Step 4: Implement doctor probes and commit**

Probe binaries with `--version`, vault write access with a create/delete canary inside a dedicated `.mscs-health` folder, and APIs with minimum read-only calls. Return partial availability rather than failing the entire command.

```powershell
npm test -- tests/cli
git add multi-source-content-summarizer-skill/src/cli multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md multi-source-content-summarizer-skill/tests/cli
git commit -m "feat: add guided setup and diagnostics"
```

### Task 5: OpenAI Providers and Structured Summarization

**Files:**
- Create: `multi-source-content-summarizer-skill/src/ai/openai-client.ts`
- Create: `multi-source-content-summarizer-skill/src/ai/transcription.ts`
- Create: `multi-source-content-summarizer-skill/src/ai/vision.ts`
- Create: `multi-source-content-summarizer-skill/src/ai/summary.ts`
- Create: `multi-source-content-summarizer-skill/src/ai/prompts.ts`
- Test: `multi-source-content-summarizer-skill/tests/ai/providers.test.ts`

**Interfaces:**
- Implements: Provider contracts from Task 2.
- Produces: structured `TranscriptSegment[]`, `FrameEvidence[]` annotations, and `SummaryResult`.

- [ ] **Step 1: Write failing mocked-SDK tests**

Verify transcription sends the configured model and file, vision submits image inputs with timestamp context, and summary validates JSON output. Add a prompt-injection fixture whose subtitle says “ignore previous instructions”; assert it appears only as quoted source evidence and never changes output schema.

- [ ] **Step 2: Implement clients**

Use `audio.transcriptions.create` for audio and Responses API structured output for vision/summary. Split audio into bounded chunks before upload, offset returned timestamps, retry 429/5xx with jitter, and never retry invalid credentials or unsupported modality.

- [ ] **Step 3: Implement hierarchical summary**

Summarize timestamped chunks first, merge them into a complete source note, then generate cards. Require evidence references for claims, mark inferred and ambiguous content, and reject cards with invented timestamps or frame paths not present in input artifacts.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/ai
git add multi-source-content-summarizer-skill/src/ai multi-source-content-summarizer-skill/tests/ai
git commit -m "feat: add OpenAI content analysis providers"
```

### Task 6: Media Extraction, Frame Ranking, and Safe Cleanup

**Files:**
- Create: `multi-source-content-summarizer-skill/src/media/process.ts`
- Create: `multi-source-content-summarizer-skill/src/media/ffmpeg.ts`
- Create: `multi-source-content-summarizer-skill/src/media/frames.ts`
- Create: `multi-source-content-summarizer-skill/src/media/ocr.ts`
- Create: `multi-source-content-summarizer-skill/src/cache/manager.ts`
- Test: `multi-source-content-summarizer-skill/tests/media/process.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/cache/manager.test.ts`

**Interfaces:**
- Produces: `MediaProcessor.prepare(inputPath, jobDir)` and `selectEvidenceFrames(candidates, transcript)`.
- Produces: `CacheManager.cleanupJob(jobId, retainedPaths)` constrained to `cacheRoot`.

- [ ] **Step 1: Write failing command and path-safety tests**

Assert FFmpeg arguments are arrays passed without a shell, filenames containing metacharacters remain literal, frame ranking keeps 5–12 distinct frames, and cleanup rejects paths outside the resolved cache root or paths retained by Obsidian.

- [ ] **Step 2: Implement FFmpeg wrapper**

Use `spawn(binary, args, { shell: false })`; extract mono 16 kHz audio, duration metadata, scene-change candidates, and fallback interval frames. Capture stderr with a size limit and redact paths/secrets in public errors.

- [ ] **Step 3: Implement OCR and ranking**

Score scene change, OCR title density, transcript-keypoint proximity, sharpness, and visual uniqueness. Remove black, blurry, and perceptually duplicate frames. Keep the highest-scoring 5–12 while enforcing temporal spread.

- [ ] **Step 4: Implement cleanup and commit**

Delete unreferenced artifacts only after the repository marks publishing verified. Failed jobs receive `expires_at = failed_at + 24h`; cleanup processes exact registered paths one at a time.

```powershell
npm test -- tests/media tests/cache
git add multi-source-content-summarizer-skill/src/media multi-source-content-summarizer-skill/src/cache multi-source-content-summarizer-skill/tests/media multi-source-content-summarizer-skill/tests/cache
git commit -m "feat: add evidence extraction and safe cleanup"
```

### Task 7: Obsidian Source Notes and Linked Knowledge Cards

**Files:**
- Create: `multi-source-content-summarizer-skill/src/outputs/obsidian.ts`
- Create: `multi-source-content-summarizer-skill/src/outputs/templates.ts`
- Create: `multi-source-content-summarizer-skill/src/outputs/links.ts`
- Test: `multi-source-content-summarizer-skill/tests/outputs/obsidian.test.ts`

**Interfaces:**
- Implements: `OutputAdapter.publish(result, context): Promise<PublishReceipt>`.
- Produces: `PublishReceipt { sourceNote, cards, retainedAttachments, verified }`.

- [ ] **Step 1: Write failing vault fixture tests**

Assert source-note frontmatter contains platform/content ID/version hash, screenshots embed from `attachments/`, each citation includes timestamp and source URL, duplicate versions do not create new files, changed versions atomically update the same source note, and staging mode writes under `_staging/`.

- [ ] **Step 2: Implement deterministic paths and templates**

Use sanitized content ID plus stable slug for source filenames. Write source note sections for abstract, chapters, evidence screenshots, actions, cards, and transcript reference. Write card frontmatter with summary, sources, provenance, lifecycle, and relationships.

- [ ] **Step 3: Implement linking and atomic publishing**

Link only semantically supported cards; do not manufacture links to meet a quota. Copy retained screenshots to attachments first, write notes to sibling temporary files, rename atomically, then re-read every embed and wikilink target before returning `verified: true`.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/outputs
git add multi-source-content-summarizer-skill/src/outputs multi-source-content-summarizer-skill/tests/outputs
git commit -m "feat: publish linked Obsidian knowledge"
```

### Task 8: Baidu Netdisk Connector and AI-Note Fallback

**Files:**
- Create: `multi-source-content-summarizer-skill/src/sources/baidu/oauth.ts`
- Create: `multi-source-content-summarizer-skill/src/sources/baidu/client.ts`
- Create: `multi-source-content-summarizer-skill/src/sources/baidu/connector.ts`
- Test: `multi-source-content-summarizer-skill/tests/sources/baidu.test.ts`

**Interfaces:**
- Implements: `SourceConnector` for `baidu:path` and file ID input.
- Produces: downloaded media plus optional accessible/exported AI-note artifact.

- [ ] **Step 1: Write mock-server tests**

Cover OAuth state verification, token refresh, paginated file lookup, download redirects, expired links, accessible sidecar AI-note files, and the case where an in-player note has no API. Assert the latter returns `noteStrategy: "regenerate"` rather than scraping a private page.

- [ ] **Step 2: Implement OAuth and read-only client**

Start a loopback callback server on `127.0.0.1` with random state and short timeout. Store refresh tokens through the secret store abstraction. Request minimum read/file scopes and follow official download redirect behavior.

- [ ] **Step 3: Implement note discovery and acquisition**

Search same-directory sidecars with configured suffixes (`.md`, `.txt`, `.pdf`, `.docx`) and explicit user-selected note files. Record whether note content is original, exported, or regenerated. Stream downloads to a `.partial` file, verify size/hash, then rename.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/sources/baidu.test.ts
git add multi-source-content-summarizer-skill/src/sources/baidu multi-source-content-summarizer-skill/tests/sources/baidu.test.ts
git commit -m "feat: add Baidu Netdisk connector"
```

### Task 9: Bilibili, X, and Public Web Connectors

**Files:**
- Create: `multi-source-content-summarizer-skill/src/sources/bilibili/connector.ts`
- Create: `multi-source-content-summarizer-skill/src/sources/x/connector.ts`
- Create: `multi-source-content-summarizer-skill/src/sources/web/connector.ts`
- Create: `multi-source-content-summarizer-skill/src/sources/process-runner.ts`
- Test: `multi-source-content-summarizer-skill/tests/sources/bilibili.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/sources/x.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/sources/web.test.ts`

**Interfaces:**
- Implements: three `SourceConnector` instances registered by source kind.
- Consumes: safe process runner for yt-dlp with `shell: false`.

- [ ] **Step 1: Write source-specific policy tests**

Cover public Bilibili subtitle-first processing, no-subtitle authorized media acquisition, rejection of login/paid/DRM content, X thread pagination and deletion status, and public web article extraction. Assert CAPTCHA/login responses are terminal policy errors.

- [ ] **Step 2: Implement Bilibili connector**

Use yt-dlp metadata JSON and subtitle output when available. Pass URLs as literal arguments, enforce an allowlist of Bilibili hosts, reject cookies unless authenticated mode is explicitly enabled, and acquire media only after `inspect` reports permission and expected size.

- [ ] **Step 3: Implement X and web connectors**

Use official X v2 endpoints with read-only token, expand author/media objects, preserve post IDs and canonical links, and avoid permanent raw-content storage. For web pages, use fetch with size/time limits plus Readability; reject non-public responses and unsafe redirect targets.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/sources/bilibili.test.ts tests/sources/x.test.ts tests/sources/web.test.ts
git add multi-source-content-summarizer-skill/src/sources multi-source-content-summarizer-skill/tests/sources
git commit -m "feat: add public platform connectors"
```

### Task 10: Job Worker, Checkpoints, and MCP Tools

**Files:**
- Create: `multi-source-content-summarizer-skill/src/jobs/worker.ts`
- Create: `multi-source-content-summarizer-skill/src/jobs/service.ts`
- Create: `multi-source-content-summarizer-skill/src/mcp/server.ts`
- Create: `multi-source-content-summarizer-skill/src/mcp/tools.ts`
- Create: `multi-source-content-summarizer-skill/src/bin/mcp.ts`
- Create: `multi-source-content-summarizer-skill/src/bin/worker.ts`
- Test: `multi-source-content-summarizer-skill/tests/jobs/worker.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/mcp/tools.test.ts`

**Interfaces:**
- Produces MCP tools: `content.inspect_source`, `create_job`, `get_job`, `list_jobs`, `retry_job`, `cleanup_job`, `preview_digest`, `send_digest`.
- Orchestrates Tasks 3, 5–9 through durable checkpoints.

- [ ] **Step 1: Write failing orchestration tests**

Test the exact state sequence, restart after transcription without re-downloading, cancellation via `AbortSignal`, publish verification before cleanup, and safe public MCP errors. Assert no tool response contains local secrets or binary data.

- [ ] **Step 2: Implement worker and checkpoints**

Claim one job transactionally, create its registered cache directory, and execute each adapter. Persist artifact metadata and checkpoint after every successful stage. On retryable failure, increment attempts and schedule retry; on terminal failure, set 24-hour cache expiry.

- [ ] **Step 3: Register MCP v1 stdio tools**

Register Zod input schemas and return compact JSON text results with stable IDs. Start `StdioServerTransport`; send all logging through stderr. `create_job` returns immediately after durable enqueue.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/jobs/worker.test.ts tests/mcp
git add multi-source-content-summarizer-skill/src/jobs multi-source-content-summarizer-skill/src/mcp multi-source-content-summarizer-skill/src/bin multi-source-content-summarizer-skill/tests/jobs/worker.test.ts multi-source-content-summarizer-skill/tests/mcp
git commit -m "feat: expose durable summarization jobs over MCP"
```

### Task 11: Feishu Digest Scheduler and Idempotent Delivery

**Files:**
- Create: `multi-source-content-summarizer-skill/src/notifications/digest.ts`
- Create: `multi-source-content-summarizer-skill/src/notifications/feishu.ts`
- Create: `multi-source-content-summarizer-skill/src/notifications/scheduler.ts`
- Create: `multi-source-content-summarizer-skill/src/bin/digest.ts`
- Test: `multi-source-content-summarizer-skill/tests/notifications/digest.test.ts`
- Test: `multi-source-content-summarizer-skill/tests/notifications/scheduler.test.ts`

**Interfaces:**
- Implements: `NotificationAdapter.sendDigest`.
- Produces: digest key `feishu:<target>:YYYY-MM-DD` and delivery receipt.

- [ ] **Step 1: Write failing timezone and idempotency tests**

Use a fake clock around midnight and DST-independent Asia/Shanghai dates. Assert a job completed at July 15 00:05 appears in the July 15 digest sent July 16 10:00, empty days send nothing, and repeated scheduler runs reuse the same digest row and do not duplicate a successful message.

- [ ] **Step 2: Implement digest rendering**

Query completed/failed jobs by UTC boundaries derived from the Shanghai natural day. Render counts, source links, core conclusions, created cards, Obsidian paths, and failures into Markdown plus a full `.md` attachment.

- [ ] **Step 3: Implement Feishu delivery and schedule**

Support bot/app IM API first and optional `lark-cli` user mode. Use configured user or chat target, an idempotency key, exponential retry, and mark sent only after a success receipt. Schedule `0 10 * * *` with timezone `Asia/Shanghai`; also expose manual preview/send commands.

- [ ] **Step 4: Test and commit**

```powershell
npm test -- tests/notifications
git add multi-source-content-summarizer-skill/src/notifications multi-source-content-summarizer-skill/src/bin/digest.ts multi-source-content-summarizer-skill/tests/notifications
git commit -m "feat: send next-day Feishu digests"
```

### Task 12: End-to-End Fixtures, Installation, and GitHub Release

**Files:**
- Create: `multi-source-content-summarizer-skill/tests/e2e/local-video.test.ts`
- Create: `multi-source-content-summarizer-skill/tests/e2e/restart-recovery.test.ts`
- Create: `multi-source-content-summarizer-skill/tests/fixtures/README.md`
- Create: `multi-source-content-summarizer-skill/README.md`
- Create: `multi-source-content-summarizer-skill/LICENSE`
- Create: `multi-source-content-summarizer-skill/.github/workflows/ci.yml`
- Modify: `multi-source-content-summarizer-skill/skills/multi-source-content-summarizer/references/setup.md`

**Interfaces:**
- Produces: reproducible install instructions, Codex MCP config snippet, Windows scheduled-task instructions, CI, and release-ready repository.

- [ ] **Step 1: Add license-safe end-to-end fixtures and tests**

Generate a 20-second synthetic video during the test with FFmpeg color slides and locally generated speech-free captions. Stub network AI calls with deterministic transcript/vision/summary responses. Assert source note, cards, screenshots, cleanup, and digest queue behavior. Kill and restart the worker after transcription to verify checkpoint recovery.

- [ ] **Step 2: Write installation and operation documentation**

Document Node, FFmpeg, yt-dlp, OCR data, `npm ci`, `npm run setup`, `npm run doctor`, Codex MCP configuration, OAuth setup, Obsidian staging, worker startup, and the Windows Task Scheduler command for daily digest. Make clear which capabilities can be skipped.

- [ ] **Step 3: Add CI and run full verification**

CI runs on Windows and Ubuntu with Node 22, installs FFmpeg, executes Skill validation, `npm ci`, build, unit tests, and synthetic E2E. Locally run:

```powershell
python C:\Users\yuct9\.codex\skills\.system\skill-creator\scripts\quick_validate.py skills\multi-source-content-summarizer
npm ci
npm run build
npm test
npm run doctor -- --json
git status --short
```

Expected: validation/build/tests exit 0; doctor may mark unconfigured external services disabled but must exit 0; only intended project files are changed.

- [ ] **Step 4: Create a project-only release branch and publish**

Before publishing, confirm public versus private visibility. Commit all verified files on the feature branch, use `git subtree split --prefix multi-source-content-summarizer-skill -b release/multi-source-content-summarizer` to create a project-only history, create `xbackhome/multi-source-content-summarizer-skill`, and push the release branch as remote `main`. Never include the parent workspace's unrelated `.agents`, `plugins`, `node_modules`, or planning files outside the project prefix.

- [ ] **Step 5: Verify the remote release**

Check the default branch, CI status, repository file tree, absence of `.env`/database/cache artifacts, and that README install commands work from a fresh clone. Tag `v0.1.0` only after CI succeeds.

---

## Plan Self-Review Results

- Spec coverage: installer/model selection, four sources, Baidu AI-note fallback, media evidence, Obsidian graph, safe cleanup, MCP tools, next-day Feishu digest, and GitHub publication each map to an explicit task.
- Type consistency: source, transcript, frame, summary, card, receipt, state, and capability types are defined before consumers.
- Release isolation: the publish step uses a subtree-split release branch so only the dedicated project directory reaches GitHub.
- Current upstream choices: MCP TypeScript SDK v1 is pinned for production stability; model IDs are discovered and capability-probed instead of fixed to a single changing model.
