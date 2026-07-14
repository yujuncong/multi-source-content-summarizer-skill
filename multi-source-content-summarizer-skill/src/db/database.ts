import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

import type { AppConfig } from "../config/schema.js";
import { migrate } from "./migrate.js";

export type DatabaseLocation = string | Pick<AppConfig, "cacheRoot">;

export function openDatabase(location: DatabaseLocation): Database.Database {
  const path = typeof location === "string" ? location : join(location.cacheRoot, "jobs.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const database = new Database(path);
  try {
    database.pragma("foreign_keys = ON");
    database.pragma("busy_timeout = 5000");
    migrate(database);
    return database;
  } catch (error) {
    try {
      database.close();
    } catch {
      // Preserve the initialization error after making the best effort to release the file handle.
    }
    throw error;
  }
}
