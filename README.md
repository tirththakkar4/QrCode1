# Tirth T QR Hub — Dynamic QR Generator & Activation System

Full-stack dynamic QR code generation, activation, and HTTP `302` redirection system powered by Node.js, built-in SQLite (`node:sqlite`), and plain HTML/CSS/JS.

## Project Structure

- `server.js` — Node.js HTTP server, SQLite database (`data/qr_hub.db`), rate limiting, signed admin session auth, security validation, API routes, and dynamic `/qr/:id` HTTP `302` redirects
- `package.json` — Project metadata and start script (`npm start` / `node server.js`, zero external dependencies)
- `index.html` — Application shell, Google Fonts (`Bricolage Grotesque` & `Inter`), and `qrcodejs` `1.0.0` (cdnjs)
- `styles.css` — Responsive design system (`360px`+), automatic device dark mode, and `prefers-reduced-motion` animations
- `app.js` — Frontend SPA for the Home starter QR grid (`/`), `"CONNECT YOUR QR"` activation screen (`/qr/:id`), and Admin Dashboard (`/admin`)
- `README.md` — Setup, API, and usage guide

---

## Running Locally

Requires **Node.js 22+** (uses built-in `node:sqlite`). No `npm install` or build step needed.

```bash
node server.js
```

Then open:
- **Public Page**: `http://localhost:4000/`
- **Admin Dashboard**: `http://localhost:4000/admin` (default password: `Tirth_765`, override with `ADMIN_PASSWORD=...`)

---

## How Dynamic Redirection Works

1. **Before Activation**: Each QR code encodes `<origin>/qr/<id>?token=<unique_token>`. Scanning it opens **CONNECT YOUR QR**, where a user pastes a valid `http://` or `https://` URL and clicks **ACTIVATE QR**.
2. **Database Update**: The backend verifies the QR token (`timingSafeEqual`), validates the URL, and atomically updates the SQLite `qr_codes` row (`destination_url`, `status = 'active'`, `activated_at`, `updated_at`).
3. **After Activation**: Scanning the **exact same QR code** triggers an immediate **HTTP `302` redirect** directly to the connected destination URL. Updating or deactivating the URL in `/admin` takes effect immediately on the next scan without regenerating the QR image.

---

## Database Schema (`qr_codes`)

- `id` — Unique 8-character QR ID
- `token` — Unique 32-character cryptographic activation token
- `destination_url` — Validated `http://` or `https://` target URL
- `status` — `'inactive'` or `'active'`
- `is_public_example` — `1` for starter home QR codes (`DEMO01`–`DEMO05`), `0` for Admin-created codes
- `scan_count` — Redirect counter
- `created_at`, `activated_at`, `updated_at` — ISO-8601 timestamps
