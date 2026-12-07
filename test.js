"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tirth-qr-test-"));
const tmpDbPath = path.join(tmpDir, "test_qr_hub.db");

process.env.QR_DB_PATH = tmpDbPath;
process.env.ADMIN_PASSWORD = "TestAdminPassword_123";
process.env.SESSION_SECRET = "test-session-secret-for-unit-tests";

const { server, db, validateDestinationUrl } = require("./server");

let baseUrl = "";
let adminCookie = "";
let createdQr = null;

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("URL validator accepts valid HTTP/HTTPS URLs and rejects dangerous or malformed URLs", () => {
  assert.equal(validateDestinationUrl("https://example.com").valid, true);
  assert.equal(validateDestinationUrl("http://localhost:4000/test").valid, true);
  assert.equal(validateDestinationUrl("https://sub.domain.org/path?a=1#b").valid, true);

  const invalidCases = [
    "",
    "   ",
    "not-a-url",
    "example.com",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "https://.",
    "https://invalid",
    "https://user:pass@example.com",
    "https://example.com/has space"
  ];
  for (const input of invalidCases) {
    const res = validateDestinationUrl(input);
    assert.equal(res.valid, false, `Expected invalid URL: ${input}`);
    assert.equal(res.message, "Please enter a valid website URL.");
  }
});

test("Public starter examples are seeded and tokens are never leaked on /api/qr/:id", async () => {
  const exRes = await fetch(`${baseUrl}/api/examples`);
  assert.equal(exRes.status, 200);
  const exData = await exRes.json();
  assert.equal(exData.examples.length, 5);
  assert.equal(exData.examples[0].id, "DEMO01");
  assert.equal(exData.examples[0].status, "inactive");

  const statusRes = await fetch(`${baseUrl}/api/qr/DEMO01`);
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.status, "inactive");
  assert.equal(statusData.tokenValid, false);
  assert.equal(statusData.token, undefined);
  assert.equal(statusData.message, "This QR code has not been activated yet.");
});

test("Admin authentication protects /api/admin/codes and issues signed session cookie", async () => {
  const unauthRes = await fetch(`${baseUrl}/api/admin/codes`);
  assert.equal(unauthRes.status, 401);

  const badLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" })
  });
  assert.equal(badLoginRes.status, 401);

  const goodLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "TestAdminPassword_123" })
  });
  assert.equal(goodLoginRes.status, 200);
  const setCookie = goodLoginRes.headers.get("set-cookie");
  assert.ok(setCookie && setCookie.includes("HttpOnly"));
  adminCookie = setCookie.split(";")[0];

  const sessionRes = await fetch(`${baseUrl}/api/admin/session`, {
    headers: { Cookie: adminCookie }
  });
  assert.equal(sessionRes.status, 200);
  assert.equal((await sessionRes.json()).authenticated, true);
});

test("Admin generates a unique QR code and scanning it while inactive serves CONNECT YOUR QR shell", async () => {
  const createRes = await fetch(`${baseUrl}/api/admin/codes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: adminCookie
    },
    body: JSON.stringify({ count: 1 })
  });
  assert.equal(createRes.status, 201);
  const createData = await createRes.json();
  assert.equal(createData.codes.length, 1);
  createdQr = createData.codes[0];
  assert.match(createdQr.id, /^[A-Za-z0-9]{8}$/);
  assert.match(createdQr.token, /^[a-f0-9]{32}$/);
  assert.equal(createdQr.status, "inactive");

  const scanRes = await fetch(`${baseUrl}/qr/${createdQr.id}?token=${createdQr.token}`, {
    redirect: "manual"
  });
  assert.equal(scanRes.status, 200);
  const html = await scanRes.text();
  assert.ok(html.includes("Tirth T QR Hub"));
});

test("Activation rejects unauthorized tokens, invalid URLs, and malformed payloads", async () => {
  const noTokenRes = await fetch(`${baseUrl}/api/qr/${createdQr.id}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://example.com" })
  });
  assert.equal(noTokenRes.status, 403);

  const badUrlRes = await fetch(`${baseUrl}/api/qr/${createdQr.id}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "javascript:alert(1)", token: createdQr.token })
  });
  assert.equal(badUrlRes.status, 400);
  assert.equal((await badUrlRes.json()).error, "Please enter a valid website URL.");

  const nullJsonRes = await fetch(`${baseUrl}/api/qr/${createdQr.id}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "null"
  });
  assert.equal(nullJsonRes.status, 400);

  const badEncodingRes = await fetch(`${baseUrl}/api/qr/%E0%A4%A`);
  assert.equal(badEncodingRes.status, 400);
});

test("Activating QR updates SQLite and subsequent scans of the exact same QR redirect via HTTP 302", async () => {
  const activateRes = await fetch(`${baseUrl}/api/qr/${createdQr.id}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://example.com/official",
      token: createdQr.token
    })
  });
  assert.equal(activateRes.status, 200);
  const activateData = await activateRes.json();
  assert.equal(activateData.status, "active");
  assert.equal(activateData.destinationUrl, "https://example.com/official");
  assert.equal(activateData.message, "Your QR code has been successfully activated!");

  // Verify database row persisted and token did NOT change
  const row = db.prepare("SELECT * FROM qr_codes WHERE id = ?").get(createdQr.id);
  assert.equal(row.status, "active");
  assert.equal(row.destination_url, "https://example.com/official");
  assert.equal(row.token, createdQr.token);
  assert.ok(row.activated_at);

  // Re-activation must return 409 already connected
  const reactivateRes = await fetch(`${baseUrl}/api/qr/${createdQr.id}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://another.example.com",
      token: createdQr.token
    })
  });
  assert.equal(reactivateRes.status, 409);
  assert.equal((await reactivateRes.json()).error, "This QR code is already connected to a website.");

  // Scan exact same QR URL -> HTTP 302 redirect
  const redirectRes = await fetch(`${baseUrl}/qr/${createdQr.id}?token=${createdQr.token}`, {
    redirect: "manual"
  });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get("location"), "https://example.com/official");
  assert.equal(redirectRes.headers.get("pragma"), "no-cache");

  const afterScanRow = db.prepare("SELECT scan_count FROM qr_codes WHERE id = ?").get(createdQr.id);
  assert.equal(afterScanRow.scan_count, 1);
});

test("Admin can update destination URL and deactivate QR without changing QR ID or token", async () => {
  const updateRes = await fetch(`${baseUrl}/api/admin/codes/${createdQr.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Cookie: adminCookie
    },
    body: JSON.stringify({ destinationUrl: "https://updated.example.org/landing" })
  });
  assert.equal(updateRes.status, 200);
  const updateData = await updateRes.json();
  assert.equal(updateData.code.destinationUrl, "https://updated.example.org/landing");
  assert.equal(updateData.code.token, createdQr.token);

  // Scan again -> redirects to new destination
  const redirectRes = await fetch(`${baseUrl}/qr/${createdQr.id}?token=${createdQr.token}`, {
    redirect: "manual"
  });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get("location"), "https://updated.example.org/landing");

  // Deactivate QR
  const deactRes = await fetch(`${baseUrl}/api/admin/codes/${createdQr.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Cookie: adminCookie
    },
    body: JSON.stringify({ action: "deactivate" })
  });
  assert.equal(deactRes.status, 200);
  const deactData = await deactRes.json();
  assert.equal(deactData.code.status, "inactive");
  assert.equal(deactData.code.destinationUrl, "");
  assert.equal(deactData.code.activatedAt, null);

  // Scan again -> back to HTML activation page (200, no redirect)
  const inactiveScanRes = await fetch(`${baseUrl}/qr/${createdQr.id}?token=${createdQr.token}`, {
    redirect: "manual"
  });
  assert.equal(inactiveScanRes.status, 200);

  // Starter example cannot be deleted, admin code can be deleted
  const delStarterRes = await fetch(`${baseUrl}/api/admin/codes/DEMO01`, {
    method: "DELETE",
    headers: { Cookie: adminCookie }
  });
  assert.equal(delStarterRes.status, 400);

  const delAdminRes = await fetch(`${baseUrl}/api/admin/codes/${createdQr.id}`, {
    method: "DELETE",
    headers: { Cookie: adminCookie }
  });
  assert.equal(delAdminRes.status, 200);
});
