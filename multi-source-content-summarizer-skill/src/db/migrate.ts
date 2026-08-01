import type Database from "better-sqlite3";

function migrateUnsafe(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      source_key TEXT NOT NULL,
      source_locator TEXT NOT NULL DEFAULT '',
      source_json TEXT NOT NULL,
      request_json TEXT NOT NULL DEFAULT '{"summaryInstructions":"Summarize the source","obsidian":{"project":"Inbox","tags":[]},"screenshots":{"policy":"key","maxCount":8}}',
      source_version TEXT NOT NULL DEFAULT 'legacy',
      version_hash TEXT NOT NULL DEFAULT 'legacy',
      cleanup_status TEXT NOT NULL DEFAULT 'none',
      cleanup_retained_json TEXT NOT NULL DEFAULT '[]',
      cleanup_attempts INTEGER NOT NULL DEFAULT 0,
      cleanup_next_attempt_at TEXT,
      cleanup_error_json TEXT,
      state TEXT NOT NULL,
      checkpoint_state TEXT,
      error_json TEXT,
      claimed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      failed_at TEXT,
      expires_at TEXT,
      publishing_verified INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT,
      worker_token TEXT,
      worker_id TEXT,
      lease_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_source_key_unique ON jobs(source_key);

    CREATE TABLE IF NOT EXISTS job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      from_state TEXT NOT NULL,
      to_state TEXT NOT NULL,
      error_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      path TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_versions (
      source_key TEXT PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS digests (
      id TEXT PRIMARY KEY,
      digest_key TEXT NOT NULL UNIQUE,
      target TEXT NOT NULL,
      digest_date TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until TEXT,
      next_attempt_at TEXT,
      steps_json TEXT NOT NULL DEFAULT '{}',
      receipt_json TEXT,
      error_json TEXT,
      attachment_path TEXT,
      cleanup_attempts INTEGER NOT NULL DEFAULT 0,
      cleanup_next_attempt_at TEXT,
      cleanup_error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      sent_at TEXT
    );

    CREATE TABLE IF NOT EXISTS source_snapshots (
      hash TEXT PRIMARY KEY,
      source_job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
      source_json TEXT NOT NULL,
      version_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY,
      collection_key TEXT NOT NULL UNIQUE,
      request_json TEXT NOT NULL,
      missing_source_policy TEXT NOT NULL,
      state TEXT NOT NULL,
      checkpoint_state TEXT,
      error_json TEXT,
      claimed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      failed_at TEXT,
      worker_token TEXT,
      worker_id TEXT,
      lease_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS collections_claimable_index ON collections(state, lease_until, created_at);

    CREATE TABLE IF NOT EXISTS collection_members (
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      version_hash TEXT NOT NULL,
      snapshot_hash TEXT REFERENCES source_snapshots(hash),
      source_json TEXT NOT NULL,
      missing_code TEXT,
      PRIMARY KEY (collection_id, job_id),
      UNIQUE (collection_id, ordinal)
    );

    CREATE TABLE IF NOT EXISTS collection_stages (
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (collection_id, stage)
    );

    CREATE TABLE IF NOT EXISTS source_distillations (
      cache_key TEXT PRIMARY KEY,
      source_snapshot_hash TEXT NOT NULL REFERENCES source_snapshots(hash) ON DELETE CASCADE,
      source_job_id TEXT NOT NULL REFERENCES jobs(id),
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS source_distillations_snapshot_index ON source_distillations(source_snapshot_hash);

    CREATE TABLE IF NOT EXISTS collection_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      from_state TEXT NOT NULL,
      to_state TEXT NOT NULL,
      error_json TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const digestColumns = new Set(
    (database.prepare("PRAGMA table_info(digests)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  if (!digestColumns.has("digest_key")) {
    database.exec(`
      ALTER TABLE digests RENAME TO digests_legacy;
      CREATE TABLE digests (
        id TEXT PRIMARY KEY, digest_key TEXT NOT NULL UNIQUE, target TEXT NOT NULL, digest_date TEXT NOT NULL,
        status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until TEXT,
        next_attempt_at TEXT, steps_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_json TEXT,
        attachment_path TEXT, cleanup_attempts INTEGER NOT NULL DEFAULT 0, cleanup_next_attempt_at TEXT, cleanup_error_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT
      );
      INSERT INTO digests (id, digest_key, target, digest_date, status, receipt_json, created_at, updated_at, sent_at)
        SELECT id, 'legacy:' || digest_date, 'legacy', digest_date, 'sent', '{}', sent_at, sent_at, sent_at FROM digests_legacy;
      DROP TABLE digests_legacy;
      CREATE UNIQUE INDEX digests_target_date_unique ON digests(target, digest_date);
    `);
  }
  const currentDigestColumns = new Set((database.prepare("PRAGMA table_info(digests)").all() as Array<{ name: string }>).map((row) => row.name));
  for (const [name, definition] of Object.entries({ cleanup_attempts: "INTEGER NOT NULL DEFAULT 0", cleanup_next_attempt_at: "TEXT", cleanup_error_json: "TEXT" })) if (!currentDigestColumns.has(name)) database.exec(`ALTER TABLE digests ADD COLUMN ${name} ${definition}`);
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS digests_target_date_unique ON digests(target, digest_date)");

  const columns = new Set(
    (database.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const additions: Record<string, string> = {
    attempts: "INTEGER NOT NULL DEFAULT 0",
    next_attempt_at: "TEXT",
    failed_at: "TEXT",
    expires_at: "TEXT",
    publishing_verified: "INTEGER NOT NULL DEFAULT 0",
    completed_at: "TEXT",
    worker_token: "TEXT",
    worker_id: "TEXT",
    lease_until: "TEXT",
    request_json: "TEXT NOT NULL DEFAULT '{\"summaryInstructions\":\"Summarize the source\",\"obsidian\":{\"project\":\"Inbox\",\"tags\":[]},\"screenshots\":{\"policy\":\"key\",\"maxCount\":8}}'",
    source_version: "TEXT NOT NULL DEFAULT 'legacy'",
    version_hash: "TEXT NOT NULL DEFAULT 'legacy'",
    cleanup_status: "TEXT NOT NULL DEFAULT 'none'",
    cleanup_retained_json: "TEXT NOT NULL DEFAULT '[]'",
    cleanup_attempts: "INTEGER NOT NULL DEFAULT 0",
    cleanup_next_attempt_at: "TEXT",
    cleanup_error_json: "TEXT",
    source_locator: "TEXT NOT NULL DEFAULT ''",
  };
  for (const [name, definition] of Object.entries(additions)) {
    if (!columns.has(name)) database.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${definition}`);
  }
  const collectionColumns = new Set(
    (database.prepare("PRAGMA table_info(collections)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  for (const [name, definition] of Object.entries({ next_attempt_at: "TEXT", failed_at: "TEXT" })) {
    if (!collectionColumns.has(name)) database.exec(`ALTER TABLE collections ADD COLUMN ${name} ${definition}`);
  }
  if (!columns.has("source_locator")) {
    const rows = database.prepare("SELECT id, source_json, state, updated_at FROM jobs WHERE source_locator = ''").all() as Array<{ id: string; source_json: string; state: string; updated_at: string }>;
    const recover = database.prepare("UPDATE jobs SET source_locator = ? WHERE id = ?");
    const fail = database.prepare("UPDATE jobs SET state = 'failed', checkpoint_state = ?, error_json = ?, failed_at = updated_at, expires_at = ? WHERE id = ?");
    for (const row of rows) {
      let source: { kind?: string; canonicalUrl?: string } = {};
      try { source = JSON.parse(row.source_json) as typeof source; } catch { /* handled as unrecoverable */ }
      const canonical = source.canonicalUrl;
      if (["web", "x", "bilibili"].includes(source.kind ?? "") && typeof canonical === "string" && /^https?:\/\//.test(canonical)) recover.run(canonical, row.id);
      else if (row.state === "queued" || row.state === "acquiring") fail.run(row.state, JSON.stringify({ code: "LEGACY_SOURCE_LOCATOR_UNRECOVERABLE", retryable: false, publicMessage: "This pre-upgrade job cannot safely reacquire its source; create a new job with the original locator" }), new Date(new Date(row.updated_at).getTime() + 86_400_000).toISOString(), row.id);
    }
  }
  database.exec("UPDATE jobs SET completed_at = updated_at WHERE state = 'completed' AND completed_at IS NULL");
  database.exec("UPDATE jobs SET failed_at = updated_at WHERE state = 'failed' AND failed_at IS NULL");
  const artifactColumns = new Set(
    (database.prepare("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  if (!artifactColumns.has("metadata_json")) {
    database.exec("ALTER TABLE artifacts ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
  }
  database.exec("DELETE FROM artifacts WHERE rowid NOT IN (SELECT MAX(rowid) FROM artifacts GROUP BY job_id, kind)");
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS artifacts_job_kind_unique ON artifacts(job_id, kind)");
  database.exec(`CREATE TABLE IF NOT EXISTS pending_job_requests (
    id TEXT PRIMARY KEY, pending_key TEXT NOT NULL UNIQUE, request_json TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
}

export function migrate(database: Database.Database): void {
  database.transaction(() => migrateUnsafe(database))();
}
