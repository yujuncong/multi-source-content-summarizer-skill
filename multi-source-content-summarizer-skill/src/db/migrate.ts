import type Database from "better-sqlite3";

export function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      source_key TEXT NOT NULL,
      source_json TEXT NOT NULL,
      state TEXT NOT NULL,
      checkpoint_state TEXT,
      error_json TEXT,
      claimed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      failed_at TEXT,
      expires_at TEXT,
      publishing_verified INTEGER NOT NULL DEFAULT 0,
      worker_token TEXT,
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
      digest_date TEXT NOT NULL,
      sent_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS digests_digest_date_unique ON digests(digest_date);
  `);

  const columns = new Set(
    (database.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const additions: Record<string, string> = {
    attempts: "INTEGER NOT NULL DEFAULT 0",
    next_attempt_at: "TEXT",
    failed_at: "TEXT",
    expires_at: "TEXT",
    publishing_verified: "INTEGER NOT NULL DEFAULT 0",
    worker_token: "TEXT",
    lease_until: "TEXT",
  };
  for (const [name, definition] of Object.entries(additions)) {
    if (!columns.has(name)) database.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${definition}`);
  }
  const artifactColumns = new Set(
    (database.prepare("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  if (!artifactColumns.has("metadata_json")) {
    database.exec("ALTER TABLE artifacts ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
  }
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS artifacts_job_kind_unique ON artifacts(job_id, kind)");
}
