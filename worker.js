/**
 * Cloudflare-native QR Hub: Workers + D1 + Workers Assets.
 * No external Node/Render backend.
 */
const COOKIE = "tirth_qr_admin_session";
const SESSION_TTL = 24 * 60 * 60;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: {
    "cache-control": "no-store, no-cache, must-revalidate",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    ...headers
  }});
}
function validId(id) { return typeof id === "string" && /^[A-Za-z0-9]{4,32}$/.test(id); }
function safeDecode(value) { try { return decodeURIComponent(value); } catch { return null; } }
function validateUrl(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048 || /[\s\x00-\x1F\x7F]/.test(raw)) return null;
  try {
    const u = new URL(raw.trim());
    if (!["http:", "https:"].includes(u.protocol) || !u.hostname || u.username || u.password) return null;
    return u.toString();
  } catch { return null; }
}
function randomHex(bytes = 16) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return [...a].map(x => x.toString(16).padStart(2, "0")).join("");
}
function randomId(length = 8) {
  const a = new Uint8Array(length); crypto.getRandomValues(a);
  return [...a].map(x => ALPHABET[x % ALPHABET.length]).join("");
}
function cookieValue(request) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i >= 0 && part.slice(0, i).trim() === COOKIE) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}
function b64url(bytes) {
  let s = ""; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function unb64url(s) {
  const v = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(v + "=".repeat((4 - v.length % 4) % 4)), c => c.charCodeAt(0));
}
async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
async function makeSession(env) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({role:"admin", exp:Math.floor(Date.now()/1000)+SESSION_TTL})));
  return payload + "." + await sign(payload, env.SESSION_SECRET);
}
async function isAdmin(request, env) {
  if (!env.SESSION_SECRET) return false;
  const parts = cookieValue(request).split(".");
  if (parts.length !== 2) return false;
  if (await sign(parts[0], env.SESSION_SECRET) !== parts[1]) return false;
  try {
    const p = JSON.parse(new TextDecoder().decode(unb64url(parts[0])));
    return p.role === "admin" && p.exp > Math.floor(Date.now()/1000);
  } catch { return false; }
}
function cookie(token, maxAge) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
async function bodyJson(request) {
  const text = await request.text();
  if (text.length > 16384) throw new Error("too_large");
  const value = text ? JSON.parse(text) : {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
  return value;
}
function serialize(r) {
  return {id:r.id, token:r.token, destinationUrl:r.destination_url, status:r.status,
    isPublicExample:Boolean(r.is_public_example), scanCount:r.scan_count,
    createdAt:r.created_at, activatedAt:r.activated_at, updatedAt:r.updated_at};
}
async function handle(request, env) {
  if (!env.DB) return json({error:"D1 binding DB is missing."}, 500);
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const db = env.DB;
  const api = path.startsWith("/api/");
  if (api && method !== "OPTIONS") {
    // Small per-isolate guard; use Cloudflare rate limiting rules for global enforcement.
  }

  const qrRoute = /^\/qr\/([^/]+)\/?$/.exec(path);
  if (method === "GET" && qrRoute) {
    const id = safeDecode(qrRoute[1]);
    if (validId(id)) {
      const row = await db.prepare("SELECT status,destination_url FROM qr_codes WHERE id=?").bind(id).first();
      if (row?.status === "active" && row.destination_url) {
        const destination = validateUrl(row.destination_url);
        if (destination) {
          await db.prepare("UPDATE qr_codes SET scan_count=scan_count+1 WHERE id=?").bind(id).run();
          return new Response(null, {status:302, headers:{"location":destination,"cache-control":"no-store, no-cache, must-revalidate","pragma":"no-cache","expires":"0","x-content-type-options":"nosniff"}});
        }
      }
    }
    return env.ASSETS.fetch(new Request(new URL("/", url), request));
  }

  if (method === "GET" && path === "/api/examples") {
    const {results=[]} = await db.prepare("SELECT id,token,destination_url,status,scan_count,created_at,activated_at,updated_at FROM qr_codes WHERE is_public_example=1 ORDER BY id ASC").all();
    return json({examples:results.map(r=>({id:r.id,token:r.token,destinationUrl:r.destination_url,status:r.status,scanCount:r.scan_count,createdAt:r.created_at,activatedAt:r.activated_at,updatedAt:r.updated_at}))});
  }

  let m = /^\/api\/qr\/([^/]+)$/.exec(path);
  if (method === "GET" && m) {
    const id=safeDecode(m[1]); if(!validId(id)) return json({error:"Invalid QR code ID."},400);
    const row=await db.prepare("SELECT id,token,destination_url,status,created_at,activated_at,updated_at FROM qr_codes WHERE id=?").bind(id).first();
    if(!row) return json({error:"This QR code is no longer available."},404);
    if(row.status==="active" && row.destination_url) return json({id:row.id,status:"active",destinationUrl:row.destination_url,activatedAt:row.activated_at,message:"This QR code is already connected to a website."});
    const provided=url.searchParams.get("token")||"";
    return json({id:row.id,status:"inactive",tokenValid:provided.length>0 && provided===row.token,message:"This QR code has not been activated yet."});
  }

  m = /^\/api\/qr\/([^/]+)\/activate$/.exec(path);
  if(method==="POST" && m) {
    const id=safeDecode(m[1]); if(!validId(id)) return json({error:"Invalid QR code ID."},400);
    let b; try{b=await bodyJson(request);}catch{return json({error:"Invalid request payload."},400);}
    const destination=validateUrl(b.url); if(!destination) return json({error:"Please enter a valid website URL."},400);
    const row=await db.prepare("SELECT token,status,destination_url FROM qr_codes WHERE id=?").bind(id).first();
    if(!row) return json({error:"This QR code is no longer available."},404);
    if(row.status==="active" || row.destination_url!=="") return json({error:"This QR code is already connected to a website.",destinationUrl:row.destination_url},409);
    if(typeof b.token!=="string" || b.token.trim()!==row.token) return json({error:"Unauthorized QR activation. Please scan the official QR code."},403);
    const now=new Date().toISOString();
    const result=await db.prepare("UPDATE qr_codes SET destination_url=?,status='active',activated_at=?,updated_at=? WHERE id=? AND status='inactive' AND destination_url=''").bind(destination,now,now,id).run();
    if(!result.meta?.changes) return json({error:"This QR code is already connected to a website."},409);
    return json({id,status:"active",destinationUrl:destination,activatedAt:now,updatedAt:now,message:"Your QR code has been successfully activated!"});
  }

  if(method==="GET" && path==="/api/admin/session") return json({authenticated:await isAdmin(request,env)});
  if(method==="POST" && path==="/api/admin/login") {
    let b;try{b=await bodyJson(request);}catch{return json({error:"Invalid request payload."},400);}
    if(!env.ADMIN_PASSWORD || typeof b.password!=="string" || b.password!==env.ADMIN_PASSWORD) return json({error:"Wrong password. Please try again."},401);
    if(!env.SESSION_SECRET) return json({error:"SESSION_SECRET is not configured."},500);
    const token=await makeSession(env);
    return json({authenticated:true},200,{"set-cookie":cookie(token,SESSION_TTL)});
  }
  if(method==="POST" && path==="/api/admin/logout") return json({authenticated:false},200,{"set-cookie":cookie("",0)});

  if(path.startsWith("/api/admin/")) {
    if(!await isAdmin(request,env)) return json({error:"Admin sign-in required."},401);
    if(method==="GET" && path==="/api/admin/codes") {
      const a=await db.prepare("SELECT * FROM qr_codes WHERE is_public_example=0 ORDER BY created_at DESC").all();
      const e=await db.prepare("SELECT * FROM qr_codes WHERE is_public_example=1 ORDER BY id ASC").all();
      return json({codes:(a.results||[]).map(serialize),examples:(e.results||[]).map(serialize)});
    }
    if(method==="POST" && path==="/api/admin/codes") {
      let b;try{b=await bodyJson(request);}catch{return json({error:"Invalid request payload."},400);}
      const count=Number(b.count??1);if(!Number.isInteger(count)||count<1||count>20)return json({error:"Count must be between 1 and 20."},400);
      let initial="";if(typeof b.destinationUrl==="string"&&b.destinationUrl.trim()){initial=validateUrl(b.destinationUrl);if(!initial)return json({error:"Please enter a valid website URL."},400);}
      const created=[], statements=[], base=Date.now();
      for(let i=0;i<count;i++){
        let id=randomId();while(await db.prepare("SELECT 1 FROM qr_codes WHERE id=?").bind(id).first())id=randomId();
        const token=randomHex(),ts=new Date(base+i).toISOString(),status=initial?"active":"inactive",activatedAt=initial?ts:null;
        statements.push(db.prepare("INSERT INTO qr_codes (id,token,destination_url,status,is_public_example,scan_count,created_at,activated_at,updated_at) VALUES (?,?,?, ?,0,0,?,?,?)").bind(id,token,initial,status,ts,activatedAt,ts));
        created.push({id,token,destinationUrl:initial,status,isPublicExample:false,scanCount:0,createdAt:ts,activatedAt,updatedAt:ts});
      }
      await db.batch(statements);return json({codes:created},201);
    }
    m=/^\/api\/admin\/codes\/([^/]+)$/.exec(path);
    if(m){
      const id=safeDecode(m[1]);if(!validId(id))return json({error:"Invalid QR code ID."},400);
      const existing=await db.prepare("SELECT * FROM qr_codes WHERE id=?").bind(id).first();
      if(!existing)return json({error:"QR code not found."},404);
      if(method==="PATCH"){
        let b;try{b=await bodyJson(request);}catch{return json({error:"Invalid request payload."},400);}
        const now=new Date().toISOString();
        if(b.action==="deactivate") await db.prepare("UPDATE qr_codes SET destination_url='',status='inactive',activated_at=NULL,updated_at=? WHERE id=?").bind(now,id).run();
        else {const dest=validateUrl(b.destinationUrl);if(!dest)return json({error:"Please enter a valid website URL."},400);await db.prepare("UPDATE qr_codes SET destination_url=?,status='active',activated_at=?,updated_at=? WHERE id=?").bind(dest,existing.activated_at||now,now,id).run();}
        const updated=await db.prepare("SELECT * FROM qr_codes WHERE id=?").bind(id).first();return json({code:serialize(updated)});
      }
      if(method==="DELETE"){
        if(existing.is_public_example)return json({error:"Starter public QR codes cannot be deleted."},400);
        await db.prepare("DELETE FROM qr_codes WHERE id=?").bind(id).run();return json({deleted:true,id});
      }
    }
    return json({error:"Endpoint not found."},404);
  }

  if(method==="GET" && (path==="/" || path==="/admin" || path==="/admin/")) return env.ASSETS.fetch(new Request(new URL("/",url),request));
  if(method==="GET" && ["/index.html","/styles.css","/app.js"].includes(path)) return env.ASSETS.fetch(request);
  return new Response("Not found",{status:404,headers:{"content-type":"text/plain; charset=utf-8"}});
}

export default { async fetch(request, env) {
  try { return await handle(request,env); }
  catch (error) { return json({error:"Internal server error."},500); }
}};
