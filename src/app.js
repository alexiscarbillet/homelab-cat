import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createCompany } from "./company.js";
import {
  createDatabase, defaultDatabasePath, listEvents, listSchedules, listVideos, readSettings
} from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";
import { createRoku, parseRokuHost } from "./roku.js";
import { parseYoutubeLink } from "./youtube.js";

const MAX_BODY_BYTES = 4096;
const MAX_VIDEOS = 50;
const MAX_SCHEDULES = 20;
const MAX_HOURS = 14;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files are small and fixed per image: kept in memory with a gzip copy and a content ETag,
// so browsers revalidate with a 304. Outside production they are re-read on each request.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("not an object");
        }
        resolveBody(value);
      } catch {
        rejectBody(new HttpError(400, "Request body must be a JSON object."));
      }
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

// ---------------------------------------------------------------- input checks

function integer(value, { field, min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
  if (name.length < 1 || name.length > 80) {
    throw new HttpError(400, "Give the video a name of 1 to 80 characters.");
  }
  return name;
}

function scheduleInput({ days, startTime, endTime }) {
  const isTime = (value) => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (!Array.isArray(days) || days.length === 0 || new Set(days).size !== days.length ||
      !days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
    throw new HttpError(400, "Choose at least one day.");
  }
  if (!isTime(startTime) || !isTime(endTime) || startTime >= endTime) {
    throw new HttpError(400, "Choose a start time and a later end time on the same day.");
  }
  return { days: [...days].sort().join(","), startTime, endTime };
}

// ---------------------------------------------------------------- metrics

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText({ database, dbPath, company }) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const size = (suffix) => dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}${suffix}`));
  const { visit, playing } = company.status();
  const gauge = (name, help, value) => [
    `# HELP homelab_cat_${name} ${help}`, `# TYPE homelab_cat_${name} gauge`, `homelab_cat_${name} ${value}`
  ];
  return [
    ...gauge("visit_active", "1 during \"I'm leaving\" or a schedule, breaks included.", visit ? 1 : 0),
    ...gauge("playing", "1 while the app has the TV on for the cat.", playing ? 1 : 0),
    ...gauge("videos", "Videos to play.", listVideos(database).length),
    ...gauge("db_up", "Whether the SQLite database can answer a query.", 1),
    ...gauge("db_size_bytes", "Size of the SQLite database file.", size("")),
    ...gauge("db_wal_size_bytes", "Size of the SQLite write-ahead log.", size("-wal")),
    ...gauge("db_query_duration_seconds", "Duration of a simple SQLite health query.", queryDuration),
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, app) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(app));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the app port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

// ---------------------------------------------------------------- the app

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  clock = () => new Date(),
  fetchImpl = fetch,
  sleep
} = {}) {
  const roku = createRoku(parseRokuHost(env.ROKU_HOST), { fetchImpl, sleep });
  const database = createDatabase(dbPath);
  const company = createCompany({ database, roku, clock, sleep });
  const separateMetrics = Boolean(env.METRICS_PORT);

  const everything = () => ({
    status: company.status(),
    settings: readSettings(database),
    videos: listVideos(database),
    schedules: listSchedules(database),
    events: listEvents(database),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
  });

  async function handleApi(request, response, { pathname }) {
    // Everybody in the household may do everything: a personal lab certificate is enough.
    if (!identityFromRequest(request, env)) {
      recordDenied({ reason: "unauthenticated", action: "cat.api", path: pathname });
      throw new HttpError(401, "Open this page with your personal lab certificate.");
    }
    const { method } = request;
    const at = () => clock().toISOString();

    if (method === "GET" && pathname === "/api/cat") {
      await company.look();
      return sendJson(response, 200, everything());
    }

    if (method === "POST" && pathname === "/api/leave") {
      const hours = integer((await readJson(request)).hours, { field: "The time away", min: 1, max: MAX_HOURS });
      if (listVideos(database).length === 0) {
        throw new HttpError(409, "Add a video first: there is nothing to play.");
      }
      company.leave(hours);
      return sendJson(response, 202, everything());
    }

    if (method === "POST" && pathname === "/api/back") {
      await readJson(request);
      company.back();
      return sendJson(response, 202, everything());
    }

    if (method === "PUT" && pathname === "/api/settings") {
      const payload = await readJson(request);
      // Required: the TV reports no volume, so this is the level set back after the cat.
      database.prepare("UPDATE settings SET volume = ?, normal_volume = ?, play_minutes = ?, rest_minutes = ?").run(
        integer(payload.volume, { field: "The volume for the cat", min: 0, max: 30 }),
        integer(payload.normalVolume, { field: "Your TV volume", min: 0, max: 60 }),
        integer(payload.playMinutes, { field: "The playing time", min: 5, max: 240 }),
        integer(payload.restMinutes, { field: "The break", min: 0, max: 480 })
      );
      return sendJson(response, 200, everything());
    }

    if (method === "POST" && pathname === "/api/videos") {
      const payload = await readJson(request);
      const youtubeId = parseYoutubeLink(payload.link);
      if (!youtubeId) {
        throw new HttpError(400, "Paste the link of one YouTube video.");
      }
      const name = nameInput(payload.name);
      const videos = listVideos(database);
      if (videos.some((video) => video.youtubeId === youtubeId)) {
        throw new HttpError(409, "This video is already in the list.");
      }
      if (videos.length >= MAX_VIDEOS) {
        throw new HttpError(400, `Keep at most ${MAX_VIDEOS} videos.`);
      }
      database.prepare("INSERT INTO videos (id, youtube_id, name, created_at) VALUES (?, ?, ?, ?)")
        .run(randomUUID(), youtubeId, name, at());
      return sendJson(response, 201, everything());
    }

    if (method === "POST" && pathname === "/api/schedules") {
      const { days, startTime, endTime } = scheduleInput(await readJson(request));
      if (listSchedules(database).length >= MAX_SCHEDULES) {
        throw new HttpError(400, `Keep at most ${MAX_SCHEDULES} schedules.`);
      }
      database.prepare("INSERT INTO schedules (id, days, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(randomUUID(), days, startTime, endTime, at());
      return sendJson(response, 201, everything());
    }

    const scheduleId = routeId(pathname, /^\/api\/schedules\/([^/]+)$/);
    if (scheduleId && method === "PUT") {
      const { enabled } = await readJson(request);
      if (typeof enabled !== "boolean") {
        throw new HttpError(400, "Enabled must be true or false.");
      }
      const { changes } = database.prepare("UPDATE schedules SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, scheduleId);
      if (!changes) throw new HttpError(404, "Schedule not found.");
      return sendJson(response, 200, everything());
    }

    const videoId = routeId(pathname, /^\/api\/videos\/([^/]+)$/);
    if (method === "DELETE" && (videoId || scheduleId)) {
      const { changes } = database.prepare(videoId ? "DELETE FROM videos WHERE id = ?" : "DELETE FROM schedules WHERE id = ?")
        .run(videoId ?? scheduleId);
      if (!changes) throw new HttpError(404, "Not found.");
      return sendJson(response, 200, everything());
    }

    return sendJson(response, 404, { error: "Not found." });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, server);
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      return await handleApi(request, response, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      return sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
    }
  });

  server.database = database;
  server.dbPath = dbPath;
  server.company = company;
  server.on("close", () => {
    company.close();
    database.close();
  });
  return server;
}
