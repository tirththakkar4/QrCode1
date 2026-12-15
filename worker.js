/**
 * Cloudflare Worker for Tirth T QR Hub.
 * Static files are served by the Workers Assets binding.
 * API and dynamic QR routes are proxied to the existing Node.js + SQLite
 * backend on Render so the existing database and admin session remain intact.
 */
const BACKEND_ORIGIN = "https://smartqrcode-tdje.onrender.com";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/") || /^\/qr\/[^/]+\/?$/.test(url.pathname)) {
      const upstreamUrl = new URL(url.pathname + url.search, BACKEND_ORIGIN);
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-host", url.host);
      headers.set("x-forwarded-proto", url.protocol.slice(0, -1));

      const upstreamRequest = new Request(upstreamUrl, {
        method: request.method,
        headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        redirect: "manual"
      });

      try {
        const response = await fetch(upstreamRequest);
        const responseHeaders = new Headers(response.headers);
        responseHeaders.delete("access-control-allow-origin");
        responseHeaders.delete("access-control-allow-credentials");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders
        });
      } catch (_error) {
        return Response.json(
          { error: "QR backend is temporarily unavailable. Please try again." },
          { status: 502, headers: { "cache-control": "no-store" } }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};
