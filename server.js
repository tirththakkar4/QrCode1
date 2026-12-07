"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT) || 4000;
const HOST = process.env.HOST;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "Tirth_765";
const SESSION_COOKIE_NAME = "tirth_qr_admin_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const DB_PATH = process.env.QR_DB_PATH ? path.resolve(process.env.QR_DB_PATH) : path.join(DATA_DIR, "qr_hub.db");
const DB_DIR = path.dirname(DB_PATH);

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

/* ============================================================================
   SQLite Database Setup
   ============================================================================ */

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS qr_codes (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    destination_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'inactive',
    is_public_example INTEGER NOT NULL DEFAULT 0,
    scan_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    activated_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_qr_codes_created_at ON qr_codes(created_at DESC);
`);

function generateRandomId(length = 8) {
  const chars = [];
  const len = CODE_ALPHABET.length;
  const maxValid = 256 - (256 % len);
  while (chars.length < length) {
    const buf = crypto.randomBytes(16);
    for (let i = 0; i < buf.length && chars.length < length; i += 1) {
      if (buf[i] < maxValid) {
        chars.push(CODE_ALPHABET.charAt(buf[i] % len));
      }
    }
  }
  return chars.join("");
}

function generateQrToken() {
  return crypto.randomBytes(16).toString("hex");
}

function seedPublicExamples() {
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO qr_codes (
      id, token, destination_url, status, is_public_example, scan_count, created_at, activated_at, updated_at
    ) VALUES (?, ?, '', 'inactive', 1, 0, ?, NULL, ?)
  `);
  const now = new Date().toISOString();
  for (let i = 1; i <= 5; i += 1) {
    insertStmt.run(`DEMO0${i}`, generateQrToken(), now, now);
  }
}

seedPublicExamples();

/* ============================================================================
   Security, Validation & Rate Limiting
   ============================================================================ */

function isValidQrId(id) {
  return typeof id === "string" && /^[A-Za-z0-9]{4,32}$/.test(id);
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function validateDestinationUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  if (/[\s\x00-\x1F\x7F]/.test(trimmed)) {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  const host = parsed.hostname.toLowerCase();
  const isIpv6 = host.startsWith("[") && host.endsWith("]");
  const isLocalhost = host === "localhost";
  const isDomainOrIpv4 =
    host.includes(".") &&
    !host.startsWith(".") &&
    !host.endsWith(".") &&
    !host.includes("..");
  if (!isIpv6 && !isLocalhost && !isDomainOrIpv4) {
    return { valid: false, message: "Please enter a valid website URL." };
  }
  return { valid: true, url: parsed.toString() };
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const rateBuckets = new Map();

function checkRateLimit(bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  let entry = rateBuckets.get(bucketKey);
  if (!entry || now - entry.windowStart > windowMs) {
    entry = { count: 0, windowStart: now };
  }
  entry.count += 1;
  rateBuckets.set(bucketKey, entry);

  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now - v.windowStart > windowMs) {
        rateBuckets.delete(k);
      }
    }
  }
  return entry.count <= maxRequests;
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
      return forwarded.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

/* ============================================================================
   Admin Session Cookies (HMAC-SHA256 Signed)
   ============================================================================ */

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function createSessionToken() {
  const payload = JSON.stringify({ role: "admin", exp: Date.now() + SESSION_TTL_MS });
  const encoded = Buffer.from(payload, "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyAdminSession(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken || typeof rawToken !== "string") {
    return false;
  }
  const parts = rawToken.split(".");
  if (parts.length !== 2) {
    return false;
  }
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
  if (!timingSafeEqualStr(sig, expectedSig)) {
    return false;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return payload.role === "admin" && typeof payload.exp === "number" && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function setSessionCookieHeader(token, maxAgeSec) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

/* ============================================================================
   HTTP Helpers
   ============================================================================ */

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

const STATIC_CACHE = new Map();
const STATIC_FILES_META = {
  "index.html": { type: "text/html; charset=utf-8", cache: "no-store, no-cache, must-revalidate" },
  "styles.css": { type: "text/css; charset=utf-8", cache: "public, max-age=300" },
  "app.js": { type: "application/javascript; charset=utf-8", cache: "public, max-age=300" }
};

function getCachedAsset(relName) {
  const fullPath = path.join(ROOT_DIR, relName);
  const stat = fs.statSync(fullPath);
  const existing = STATIC_CACHE.get(relName);
  if (existing && existing.mtimeMs === stat.mtimeMs) {
    return existing;
  }
  const raw = fs.readFileSync(fullPath);
  const gz = zlib.gzipSync(raw);
  const entry = { mtimeMs: stat.mtimeMs, raw, gz, meta: STATIC_FILES_META[relName] };
  STATIC_CACHE.set(relName, entry);
  return entry;
}

function sendCachedAsset(req, res, relName) {
  const asset = getCachedAsset(relName);
  const acceptsGzip = /\bgzip\b/i.test(req.headers["accept-encoding"] || "");
  applySecurityHeaders(res);
  const headers = {
    "Content-Type": asset.meta.type,
    "Cache-Control": asset.meta.cache
  };
  if (acceptsGzip) {
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    res.writeHead(200, headers);
    res.end(asset.gz);
  } else {
    res.writeHead(200, headers);
    res.end(asset.raw);
  }
}

function sendHtmlFile(req, res) {
  sendCachedAsset(req, res, "index.html");
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("INVALID_JSON"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function serializeAdminCode(row) {
  return {
    id: row.id,
    token: row.token,
    destinationUrl: row.destination_url,
    status: row.status,
    isPublicExample: Boolean(row.is_public_example),
    scanCount: row.scan_count,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
    updatedAt: row.updated_at
  };
}

/* ============================================================================
   Request Router
   ============================================================================ */

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

async function handleRequest(req, res) {
  const ip = getClientIp(req);
  const reqUrl = new URL(req.url || "/", "http://localhost");
  const pathname = reqUrl.pathname;

  // General API rate limit
  if (pathname.startsWith("/api/")) {
    if (!checkRateLimit(`api:${ip}`, 150, 60 * 1000)) {
      sendJson(res, 429, { error: "Too many requests. Please wait a moment and try again." });
      return;
    }
  }

  // --------------------------------------------------------------------------
  // 1. Dynamic QR Redirect & Scan Route: GET /qr/:id
  //    - Active: immediate HTTP 302 redirect to stored destination_url
  //    - Inactive / Not found: serve SPA index.html so user sees CONNECT YOUR QR
  // --------------------------------------------------------------------------
  const qrPageMatch = /^\/qr\/([^/]+)\/?$/.exec(pathname);
  if (req.method === "GET" && qrPageMatch) {
    const id = safeDecodeURIComponent(qrPageMatch[1]);
    if (!isValidQrId(id)) {
      sendHtmlFile(req, res);
      return;
    }

    const row = db.prepare("SELECT * FROM qr_codes WHERE id = ?").get(id);
    if (row && row.status === "active" && row.destination_url) {
      const urlCheck = validateDestinationUrl(row.destination_url);
      if (urlCheck.valid) {
        db.prepare("UPDATE qr_codes SET scan_count = scan_count + 1 WHERE id = ?").run(id);
        applySecurityHeaders(res);
        res.writeHead(302, {
          Location: urlCheck.url,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
          Expires: "0"
        });
        res.end();
        return;
      }
    }

    sendHtmlFile(req, res);
    return;
  }

  // --------------------------------------------------------------------------
  // 2. Public API: List 5 public example QR codes for the Home page
  // --------------------------------------------------------------------------
  if (req.method === "GET" && pathname === "/api/examples") {
    const rows = db
      .prepare("SELECT id, token, destination_url, status, scan_count, created_at, activated_at, updated_at FROM qr_codes WHERE is_public_example = 1 ORDER BY id ASC")
      .all();
    sendJson(res, 200, {
      examples: rows.map((r) => ({
        id: r.id,
        token: r.token,
        destinationUrl: r.destination_url,
        status: r.status,
        scanCount: r.scan_count,
        createdAt: r.created_at,
        activatedAt: r.activated_at,
        updatedAt: r.updated_at
      }))
    });
    return;
  }

  // --------------------------------------------------------------------------
  // 3. Public API: Get QR status by ID (token never leaked!)
  // --------------------------------------------------------------------------
  const qrApiMatch = /^\/api\/qr\/([^/]+)$/.exec(pathname);
  if (req.method === "GET" && qrApiMatch) {
    const id = safeDecodeURIComponent(qrApiMatch[1]);
    if (!isValidQrId(id)) {
      sendJson(res, 400, { error: "Invalid QR code ID." });
      return;
    }

    const row = db
      .prepare("SELECT id, token, destination_url, status, created_at, activated_at, updated_at FROM qr_codes WHERE id = ?")
      .get(id);

    if (!row) {
      sendJson(res, 404, { error: "This QR code is no longer available." });
      return;
    }

    if (row.status === "active" && row.destination_url) {
      sendJson(res, 200, {
        id: row.id,
        status: "active",
        destinationUrl: row.destination_url,
        activatedAt: row.activated_at,
        message: "This QR code is already connected to a website."
      });
      return;
    }

    const providedToken = reqUrl.searchParams.get("token") || "";
    const tokenValid = providedToken.length > 0 && timingSafeEqualStr(providedToken, row.token);

    sendJson(res, 200, {
      id: row.id,
      status: "inactive",
      tokenValid,
      message: "This QR code has not been activated yet."
    });
    return;
  }

  // --------------------------------------------------------------------------
  // 4. Public API: Activate QR code (requires valid QR token + atomic update)
  // --------------------------------------------------------------------------
  const activateMatch = /^\/api\/qr\/([^/]+)\/activate$/.exec(pathname);
  if (req.method === "POST" && activateMatch) {
    if (!checkRateLimit(`activate:${ip}`, 20, 60 * 1000)) {
      sendJson(res, 429, { error: "Too many activation attempts. Please wait a minute and try again." });
      return;
    }

    const id = safeDecodeURIComponent(activateMatch[1]);
    if (!isValidQrId(id)) {
      sendJson(res, 400, { error: "Invalid QR code ID." });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "Invalid request payload." });
      return;
    }

    const urlCheck = validateDestinationUrl(body.url);
    if (!urlCheck.valid) {
      sendJson(res, 400, { error: "Please enter a valid website URL." });
      return;
    }

    const providedToken = typeof body.token === "string" ? body.token.trim() : "";

    try {
      db.exec("BEGIN IMMEDIATE");
      const row = db.prepare("SELECT * FROM qr_codes WHERE id = ?").get(id);
      if (!row) {
        db.exec("ROLLBACK");
        sendJson(res, 404, { error: "This QR code is no longer available." });
        return;
      }

      if (row.status === "active" || row.destination_url !== "") {
        db.exec("ROLLBACK");
        sendJson(res, 409, {
          error: "This QR code is already connected to a website.",
          destinationUrl: row.destination_url
        });
        return;
      }

      if (!providedToken || !timingSafeEqualStr(providedToken, row.token)) {
        db.exec("ROLLBACK");
        sendJson(res, 403, { error: "Unauthorized QR activation. Please scan the official QR code." });
        return;
      }

      const now = new Date().toISOString();
      const result = db
        .prepare(`
          UPDATE qr_codes
          SET destination_url = ?, status = 'active', activated_at = ?, updated_at = ?
          WHERE id = ? AND status = 'inactive' AND destination_url = ''
        `)
        .run(urlCheck.url, now, now, id);

      if (result.changes === 0) {
        db.exec("ROLLBACK");
        sendJson(res, 409, { error: "This QR code is already connected to a website." });
        return;
      }

      db.exec("COMMIT");
      sendJson(res, 200, {
        id,
        status: "active",
        destinationUrl: urlCheck.url,
        activatedAt: now,
        updatedAt: now,
        message: "Your QR code has been successfully activated!"
      });
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      sendJson(res, 500, { error: "Could not activate QR code right now. Please try again." });
    }
    return;
  }

  // --------------------------------------------------------------------------
  // 5. Admin Authentication Endpoints
  // --------------------------------------------------------------------------
  if (req.method === "GET" && pathname === "/api/admin/session") {
    sendJson(res, 200, { authenticated: verifyAdminSession(req) });
    return;
  }

  if (req.method === "POST" && pathname === "/api/admin/login") {
    if (!checkRateLimit(`login:${ip}`, 10, 5 * 60 * 1000)) {
      sendJson(res, 429, { error: "Too many login attempts. Please wait a few minutes and try again." });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "Invalid request payload." });
      return;
    }

    const password = typeof body.password === "string" ? body.password : "";
    if (!timingSafeEqualStr(password, ADMIN_PASSWORD)) {
      sendJson(res, 401, { error: "Wrong password. Please try again." });
      return;
    }

    const sessionToken = createSessionToken();
    sendJson(
      res,
      200,
      { authenticated: true },
      { "Set-Cookie": setSessionCookieHeader(sessionToken, Math.floor(SESSION_TTL_MS / 1000)) }
    );
    return;
  }

  if (req.method === "POST" && pathname === "/api/admin/logout") {
    sendJson(
      res,
      200,
      { authenticated: false },
      { "Set-Cookie": setSessionCookieHeader("", 0) }
    );
    return;
  }

  // --------------------------------------------------------------------------
  // 6. Protected Admin QR Management Endpoints
  // --------------------------------------------------------------------------
  if (pathname.startsWith("/api/admin/")) {
    if (!verifyAdminSession(req)) {
      sendJson(res, 401, { error: "Admin sign-in required." });
      return;
    }

    if (req.method === "GET" && pathname === "/api/admin/codes") {
      const rows = db
        .prepare("SELECT * FROM qr_codes WHERE is_public_example = 0 ORDER BY created_at DESC")
        .all();
      const exampleRows = db
        .prepare("SELECT * FROM qr_codes WHERE is_public_example = 1 ORDER BY id ASC")
        .all();
      sendJson(res, 200, {
        codes: rows.map(serializeAdminCode),
        examples: exampleRows.map(serializeAdminCode)
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/admin/codes") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "Invalid request payload." });
        return;
      }

      const rawCount = Number(body.count ?? 1);
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 20) {
        sendJson(res, 400, { error: "Count must be between 1 and 20." });
        return;
      }

      let initialUrl = "";
      if (typeof body.destinationUrl === "string" && body.destinationUrl.trim() !== "") {
        const check = validateDestinationUrl(body.destinationUrl);
        if (!check.valid) {
          sendJson(res, 400, { error: "Please enter a valid website URL." });
          return;
        }
        initialUrl = check.url;
      }

      const insertStmt = db.prepare(`
        INSERT INTO qr_codes (
          id, token, destination_url, status, is_public_example, scan_count, created_at, activated_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)
      `);

      const created = [];
      const baseNow = Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        for (let i = 0; i < rawCount; i += 1) {
          let newId = generateRandomId(8);
          while (db.prepare("SELECT 1 FROM qr_codes WHERE id = ?").get(newId)) {
            newId = generateRandomId(8);
          }
          const newToken = generateQrToken();
          const ts = new Date(baseNow + i).toISOString();
          const status = initialUrl ? "active" : "inactive";
          const activatedAt = initialUrl ? ts : null;
          insertStmt.run(newId, newToken, initialUrl, status, ts, activatedAt, ts);
          created.push({
            id: newId,
            token: newToken,
            destinationUrl: initialUrl,
            status,
            isPublicExample: false,
            scanCount: 0,
            createdAt: ts,
            activatedAt,
            updatedAt: ts
          });
        }
        db.exec("COMMIT");
      } catch {
        try { db.exec("ROLLBACK"); } catch {}
        sendJson(res, 500, { error: "Could not create QR codes." });
        return;
      }

      sendJson(res, 201, { codes: created });
      return;
    }

    const adminItemMatch = /^\/api\/admin\/codes\/([^/]+)$/.exec(pathname);
    if (adminItemMatch) {
      const id = safeDecodeURIComponent(adminItemMatch[1]);
      if (!isValidQrId(id)) {
        sendJson(res, 400, { error: "Invalid QR code ID." });
        return;
      }

      const existing = db.prepare("SELECT * FROM qr_codes WHERE id = ?").get(id);
      if (!existing) {
        sendJson(res, 404, { error: "QR code not found." });
        return;
      }

      if (req.method === "PATCH") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: "Invalid request payload." });
          return;
        }

        const now = new Date().toISOString();
        if (body.action === "deactivate") {
          db.prepare(`
            UPDATE qr_codes
            SET destination_url = '', status = 'inactive', activated_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(now, id);
        } else {
          const check = validateDestinationUrl(body.destinationUrl);
          if (!check.valid) {
            sendJson(res, 400, { error: "Please enter a valid website URL." });
            return;
          }
          const activatedAt = existing.activated_at || now;
          db.prepare(`
            UPDATE qr_codes
            SET destination_url = ?, status = 'active', activated_at = ?, updated_at = ?
            WHERE id = ?
          `).run(check.url, activatedAt, now, id);
        }

        const updated = db.prepare("SELECT * FROM qr_codes WHERE id = ?").get(id);
        sendJson(res, 200, { code: serializeAdminCode(updated) });
        return;
      }

      if (req.method === "DELETE") {
        if (existing.is_public_example) {
          sendJson(res, 400, { error: "Starter public QR codes cannot be deleted." });
          return;
        }
        db.prepare("DELETE FROM qr_codes WHERE id = ?").run(id);
        sendJson(res, 200, { deleted: true, id });
        return;
      }
    }

    sendJson(res, 404, { error: "Endpoint not found." });
    return;
  }

  // --------------------------------------------------------------------------
  // 7. Static Assets & SPA Pages (/, /admin)
  // --------------------------------------------------------------------------
  if (req.method === "GET") {
    if (pathname === "/" || pathname === "/admin" || pathname === "/admin/") {
      sendHtmlFile(req, res);
      return;
    }

    const safeRel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
    if (Object.prototype.hasOwnProperty.call(STATIC_FILES_META, safeRel)) {
      sendCachedAsset(req, res, safeRel);
      return;
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(() => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal server error." });
    }
  });
});

if (require.main === module) {
  const onListen = () => {
    console.log(`Tirth T QR Hub running on http://localhost:${PORT}`);
  };
  if (HOST) {
    server.listen(PORT, HOST, onListen);
  } else {
    server.listen(PORT, onListen);
  }
}

module.exports = { server, db, validateDestinationUrl, isValidQrId };
