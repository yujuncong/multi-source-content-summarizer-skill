import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/db/database.js";
import { JobRepository, type CreateJobInput } from "../../src/jobs/repository.js";
import { AppError } from "../../src/domain/errors.js";

const openDatabases: Database.Database[] = [];
const temporaryDirectories: string[] = [];

function fixtureJob(overrides: Partial<CreateJobInput> = {}): CreateJobInput {
  return {
    sourceKey: "web:example:hash1",
    source: {
      kind: "web",
      contentId: "example",
      title: "Example",
      canProcess: true,
      media: "text",
    },
    ...overrides,
  };
}

function createRepository(): { database: Database.Database; path: string; repository: JobRepository } {
  const directory = mkdtempSync(join(tmpdir(), "mscs-jobs-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "jobs.sqlite");
  const database = openDatabase(path);
  openDatabases.push(database);
  return { database, path, repository: new JobRepository(database) };
}

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("JobRepository", () => {
  it("deduplicates the same source version", () => {
    const { database, repository } = createRepository();

    const first = repository.create(fixtureJob({ sourceKey: "bilibili:BV1:hash1" }));
    const second = repository.create(fixtureJob({ sourceKey: "bilibili:BV1:hash1" }));

    expect(second.id).toBe(first.id);
    expect(database.prepare("SELECT count(*) AS count FROM source_versions").get()).toEqual({ count: 1 });
  });

  it("persists only a sanitized source DTO", () => {
    const { database, repository } = createRepository();
    const source = {
      ...fixtureJob().source,
      canonicalUrl:
        "https://username:password@example.com/watch/item?access_token=secret&signature=signed#private",
      apiKey: "runtime-secret",
    };

    const created = repository.create(fixtureJob({ source } as CreateJobInput));
    const raw = database.prepare("SELECT source_json FROM jobs WHERE id = ?").pluck().get(created.id) as string;

    expect(created.source).toEqual({
      ...fixtureJob().source,
      canonicalUrl: "https://example.com/watch/item",
    });
    expect(raw).not.toMatch(/username|password|access_token|signature|apiKey|runtime-secret|secret|signed/);
  });

  it("gets and lists durable jobs with UTC ISO timestamps", () => {
    const { repository } = createRepository();
    const created = repository.create(fixtureJob());

    expect(created.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(repository.get(created.id)).toEqual(created);
    expect(repository.list({ state: "queued" })).toEqual([created]);
    expect(repository.list({ state: "completed" })).toEqual([]);
  });

  it("persists jobs and state transitions across database reopen", () => {
    const { database, path, repository } = createRepository();
    const created = repository.create(fixtureJob());
    repository.transition(created.id, "acquiring");

    database.close();
    openDatabases.splice(openDatabases.indexOf(database), 1);
    const reopened = openDatabase(path);
    openDatabases.push(reopened);

    expect(new JobRepository(reopened).get(created.id)?.state).toBe("acquiring");
  });

  it("appends a job event in the same transaction as a transition", () => {
    const { database, repository } = createRepository();
    const created = repository.create(fixtureJob());

    const transitioned = repository.transition(created.id, "acquiring");
    const event = database
      .prepare("SELECT from_state, to_state, created_at FROM job_events WHERE job_id = ?")
      .get(created.id) as { from_state: string; to_state: string; created_at: string };

    expect(transitioned.state).toBe("acquiring");
    expect(event).toMatchObject({ from_state: "queued", to_state: "acquiring" });
    expect(event.created_at).toMatch(/Z$/);
  });

  it("rolls back the state update if its event cannot be appended", () => {
    const { database, repository } = createRepository();
    const created = repository.create(fixtureJob());
    database.exec(`
      CREATE TRIGGER reject_job_events BEFORE INSERT ON job_events
      BEGIN SELECT RAISE(ABORT, 'events unavailable'); END;
    `);

    expect(() => repository.transition(created.id, "acquiring")).toThrow(/events unavailable/i);
    expect(repository.get(created.id)?.state).toBe("queued");
  });

  it("fails with a durable error and retries at the saved checkpoint", () => {
    const { repository } = createRepository();
    const created = repository.create(fixtureJob());
    repository.transition(created.id, "acquiring");
    repository.transition(created.id, "transcribing");
    const error = new AppError({
      code: "TRANSCRIPTION_TIMEOUT",
      retryable: true,
      publicMessage: "Transcription timed out",
    });

    const failed = repository.fail(created.id, error);
    expect(failed).toMatchObject({
      state: "failed",
      checkpoint: "transcribing",
      error: {
        code: "TRANSCRIPTION_TIMEOUT",
        retryable: true,
        publicMessage: "Transcription timed out",
      },
    });
    expect(() => repository.transition(created.id, "analyzing")).toThrow(/invalid transition/i);
    expect(repository.transition(created.id, "transcribing")).toMatchObject({
      state: "transcribing",
      error: null,
    });
  });

  it("claims a job once across independent database connections and releases busy locks", () => {
    const { database: firstDatabase, path, repository: firstRepository } = createRepository();
    const created = firstRepository.create(fixtureJob());
    const secondDatabase = openDatabase(path);
    openDatabases.push(secondDatabase);
    secondDatabase.pragma("busy_timeout = 1");
    const secondRepository = new JobRepository(secondDatabase);

    firstDatabase.exec("BEGIN IMMEDIATE");
    expect(() => secondRepository.claimNext()).toThrow(/busy|locked/i);
    firstDatabase.exec("ROLLBACK");

    expect(secondRepository.claimNext()?.id).toBe(created.id);
    expect(firstRepository.claimNext()).toBeUndefined();
    expect(firstRepository.get(created.id)).toMatchObject({ state: "acquiring" });
  });

  it("allows only explicit backward recovery transitions and rejects arbitrary rewinds", () => {
    const { repository } = createRepository(); const job = repository.create(fixtureJob()); const claim = repository.claimNext({ workerId: "recovery" })!;
    expect(() => repository.rewindOwned(job.id, claim.claimToken, "completed")).toThrow(/recovery|rewind|transition/i);
    expect(() => repository.rewindOwned(job.id, claim.claimToken, "queued")).toThrow(/recovery|rewind|transition/i);
    repository.transitionOwned(job.id, claim.claimToken, "transcribing"); repository.transitionOwned(job.id, claim.claimToken, "analyzing");
    expect(repository.rewindOwned(job.id, claim.claimToken, "transcribing")).toMatchObject({ state: "transcribing" });
  });

  it("gates cleanup retries independently and preserves the publishing checkpoint when reclaimed", () => {
    const { repository } = createRepository(); const job = repository.create(fixtureJob()); const base = new Date(); const claim = repository.claimNext({ workerId: "publisher", now: base })!;
    repository.transitionOwned(job.id, claim.claimToken, "transcribing"); repository.transitionOwned(job.id, claim.claimToken, "analyzing"); repository.transitionOwned(job.id, claim.claimToken, "summarizing"); repository.transitionOwned(job.id, claim.claimToken, "publishing"); repository.completePublishingOwned(job.id, claim.claimToken, []);
    repository.recordCleanupFailureOwned(job.id, claim.claimToken, new AppError({ code: "CLEANUP_TEMP", retryable: true, publicMessage: "temporary cleanup error" }), 10_000); repository.releaseClaim(job.id, claim.claimToken);
    expect(repository.claimNext({ workerId: "too-early", now: base })).toBeUndefined();
    const retry = repository.claimNext({ workerId: "cleanup", now: new Date(base.getTime() + 20_000) })!;
    expect(retry).toMatchObject({ state: "completed", checkpoint: "publishing", cleanupStatus: "pending", cleanupAttempts: 1 });
  });

  it("marks a digest date only once", () => {
    const { repository } = createRepository();

    const first = repository.markDigestSent("2026-07-15");
    const second = repository.markDigestSent("2026-07-15");

    expect(second).toEqual(first);
    expect(first.sentAt).toMatch(/Z$/);
  });

  it("upgrades the legacy date-only digest table without losing sent receipts", () => {
    const directory = mkdtempSync(join(tmpdir(), "mscs-legacy-digest-")); temporaryDirectories.push(directory); const dbPath = join(directory, "jobs.sqlite"); const legacy = new Database(dbPath); legacy.exec("CREATE TABLE digests (id TEXT PRIMARY KEY, digest_date TEXT NOT NULL, sent_at TEXT NOT NULL); CREATE UNIQUE INDEX digests_digest_date_unique ON digests(digest_date)"); legacy.prepare("INSERT INTO digests VALUES ('old', '2026-07-15', '2026-07-16T02:00:00.000Z')").run(); legacy.close();
    const upgraded = openDatabase(dbPath); openDatabases.push(upgraded); expect(upgraded.prepare("SELECT digest_key, target, status, sent_at FROM digests").get()).toEqual({ digest_key: "legacy:2026-07-15", target: "legacy", status: "sent", sent_at: "2026-07-16T02:00:00.000Z" });
  });

  it("migrates real pre-source-locator jobs without sending an empty locator to acquisition", () => {
    const directory = mkdtempSync(join(tmpdir(), "mscs-legacy-locator-")); temporaryDirectories.push(directory); const dbPath = join(directory, "jobs.sqlite"); const legacy = new Database(dbPath);
    legacy.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, source_key TEXT NOT NULL, source_json TEXT NOT NULL, state TEXT NOT NULL, checkpoint_state TEXT, error_json TEXT, claimed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE job_events (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, from_state TEXT NOT NULL, to_state TEXT NOT NULL, error_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE artifacts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE source_versions (source_key TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);`);
    const at = "2026-07-01T00:00:00.000Z"; const web = JSON.stringify({ kind: "web", contentId: "w", title: "Web", canonicalUrl: "https://example.com/a", canProcess: true, media: "text" }); const baidu = JSON.stringify({ kind: "baidu", contentId: "b", title: "Baidu", canProcess: true, media: "video" });
    legacy.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)").run("recover", "web:w", web, "queued", "queued", at, at);
    legacy.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)").run("terminal", "baidu:b", baidu, "queued", "queued", at, at);
    legacy.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)").run("checkpointed", "baidu:c", baidu, "transcribing", "transcribing", at, at); legacy.close();

    const upgraded = openDatabase(dbPath); openDatabases.push(upgraded); const repository = new JobRepository(upgraded);
    expect(repository.get("recover")?.sourceLocator).toBe("https://example.com/a");
    expect(repository.get("terminal")).toMatchObject({ state: "failed", error: { code: "LEGACY_SOURCE_LOCATOR_UNRECOVERABLE", retryable: false } });
    expect(repository.get("checkpointed")).toMatchObject({ state: "transcribing", sourceLocator: "" });
  });

  it("backfills immutable terminal timestamps once during migration", () => {
    const { database, path, repository } = createRepository(); const completed = repository.create(fixtureJob({ sourceKey: "web:completed" })); const failed = repository.create(fixtureJob({ sourceKey: "web:failed" })); const old = "2026-07-14T16:05:00.000Z";
    database.prepare("UPDATE jobs SET state = 'completed', publishing_verified = 1, completed_at = NULL, updated_at = ? WHERE id = ?").run(old, completed.id); database.prepare("UPDATE jobs SET state = 'failed', failed_at = NULL, updated_at = ? WHERE id = ?").run(old, failed.id); database.close(); openDatabases.splice(openDatabases.indexOf(database), 1); const reopened = openDatabase(path); openDatabases.push(reopened); const upgraded = new JobRepository(reopened);
    expect(reopened.prepare("SELECT completed_at FROM jobs WHERE id = ?").pluck().get(completed.id)).toBe(old); expect(reopened.prepare("SELECT failed_at FROM jobs WHERE id = ?").pluck().get(failed.id)).toBe(old); reopened.prepare("UPDATE jobs SET updated_at = '2026-07-20T00:00:00.000Z' WHERE id = ?").run(completed.id); expect(upgraded.listDigestJobs("2026-07-14T16:00:00.000Z", "2026-07-15T16:00:00.000Z").map((job) => job.id)).toContain(completed.id);
  });

  it("transactionally resolves legacy duplicate artifact kinds before restoring uniqueness", () => {
    const { database, path, repository } = createRepository(); const job = repository.create(fixtureJob());
    database.exec("DROP INDEX artifacts_job_kind_unique");
    database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("old", job.id, "transcript", "old-path", "{}", new Date(0).toISOString());
    database.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("new", job.id, "transcript", "new-path", "{}", new Date(1).toISOString());
    database.close(); openDatabases.splice(openDatabases.indexOf(database), 1); const reopened = openDatabase(path); openDatabases.push(reopened);
    expect(reopened.prepare("SELECT id, path FROM artifacts WHERE job_id = ? AND kind = ?").all(job.id, "transcript")).toEqual([{ id: "new", path: "new-path" }]);
    expect(() => reopened.prepare("INSERT INTO artifacts (id, job_id, kind, path, metadata_json, created_at) VALUES ('again', ?, 'transcript', 'x', '{}', ?)").run(job.id, new Date().toISOString())).toThrow(/unique/i);
  });

  it.each(["2026-7-15", "2026-07-15T00:00:00Z", "2026-02-29", "2026-13-01", "not-a-date"])(
    "rejects invalid digest date %s",
    (digestDate) => {
      const { repository } = createRepository();

      expect(() => repository.markDigestSent(digestDate)).toThrow(/digest date/i);
    },
  );

  it("closes the database when migration fails so its file can be replaced", () => {
    const directory = mkdtempSync(join(tmpdir(), "mscs-bad-schema-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "jobs.sqlite");
    const incompatible = new Database(path);
    incompatible.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY)");
    incompatible.close();

    expect(() => openDatabase(path)).toThrow();
    rmSync(path, { force: true });

    const rebuilt = openDatabase(path);
    openDatabases.push(rebuilt);
    expect(rebuilt.prepare("SELECT count(*) AS count FROM jobs").get()).toEqual({ count: 0 });
  });
});
