import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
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

  it("claims each queued job at most once", () => {
    const { database, repository } = createRepository();
    const first = repository.create(fixtureJob({ sourceKey: "web:first:v1" }));
    const second = repository.create(fixtureJob({ sourceKey: "web:second:v1" }));

    expect(repository.claimNext()?.id).toBe(first.id);
    expect(new JobRepository(database).claimNext()?.id).toBe(second.id);
    expect(repository.claimNext()).toBeUndefined();
    expect(repository.get(first.id)).toMatchObject({ state: "acquiring" });
    expect(repository.get(second.id)).toMatchObject({ state: "acquiring" });
  });

  it("marks a digest date only once", () => {
    const { repository } = createRepository();

    const first = repository.markDigestSent("2026-07-15");
    const second = repository.markDigestSent("2026-07-15");

    expect(second).toEqual(first);
    expect(first.sentAt).toMatch(/Z$/);
  });
});
