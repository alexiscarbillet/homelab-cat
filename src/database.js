import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "cat.sqlite");
}

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- One row. volume: steps up from silence (0 to 100 on the TV). normal_volume: set back before
    -- the TV is switched off; NULL leaves it low.
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      volume INTEGER NOT NULL DEFAULT 8 CHECK (volume BETWEEN 0 AND 30),
      normal_volume INTEGER CHECK (normal_volume BETWEEN 0 AND 60),
      play_minutes INTEGER NOT NULL DEFAULT 60 CHECK (play_minutes BETWEEN 5 AND 240),
      rest_minutes INTEGER NOT NULL DEFAULT 60 CHECK (rest_minutes BETWEEN 0 AND 480)
    ) STRICT;
    INSERT OR IGNORE INTO settings (id) VALUES (1);

    CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY,
      youtube_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
      last_played_at TEXT,
      created_at TEXT NOT NULL
    ) STRICT;

    -- days: ISO week days ("1,2,3": Monday to Wednesday). Times are local, within one day.
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      days TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      CHECK (start_time < end_time)
    ) STRICT;

    -- What must survive a restart of the app (company.js): away, playing, held.
    CREATE TABLE IF NOT EXISTS state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL
    ) STRICT;
  `);
  return database;
}

export function readSettings(database) {
  return { ...database.prepare(`
    SELECT volume, normal_volume AS normalVolume, play_minutes AS playMinutes, rest_minutes AS restMinutes FROM settings
  `).get() };
}

export function listVideos(database) {
  return database.prepare(`
    SELECT id, youtube_id AS youtubeId, name, last_played_at AS lastPlayedAt FROM videos ORDER BY created_at, id
  `).all().map((row) => ({ ...row }));
}

export function listSchedules(database) {
  return database.prepare(`
    SELECT id, days, start_time AS startTime, end_time AS endTime, enabled FROM schedules ORDER BY start_time, created_at
  `).all().map((row) => ({ ...row, days: row.days.split(",").map(Number), enabled: row.enabled === 1 }));
}

export function readState(database, key) {
  const row = database.prepare("SELECT value FROM state WHERE key = ?").get(key);
  return row ? JSON.parse(row.value) : null;
}

export function writeState(database, key, value) {
  if (value === null) database.prepare("DELETE FROM state WHERE key = ?").run(key);
  else {
    database.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }
}

export function addEvent(database, at, kind, message) {
  database.prepare("INSERT INTO events (at, kind, message) VALUES (?, ?, ?)").run(at.toISOString(), kind, message);
  database.prepare("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - 200").run();
}

export function listEvents(database, limit = 30) {
  return database.prepare("SELECT at, kind, message FROM events ORDER BY id DESC LIMIT ?").all(limit).map((row) => ({ ...row }));
}
