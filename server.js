// Static file server + enrollment endpoint (no dependencies).
// POST /api/enroll creates a Lead in Twenty CRM and links it to the chosen course(s).
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = __dirname;

// Load .env if present (when run directly via `node server.js` without Docker)
try {
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined) process.env[key] = val;
      }
    }
  }
} catch {}

const PORT = Number(process.env.PORT || 4232);
const TWENTY_URL = (process.env.TWENTY_URL || '').replace(/\/+$/, '');
const TWENTY_API_KEY = process.env.TWENTY_API_KEY || '';
// WordPress REST API base URL (e.g. https://blog.erasight.vn/wp-json/wp/v2)
const WP_API_URL = (process.env.WP_API_URL || '').replace(/\/+$/, '');
// Google Tag Manager container (optional, e.g. GTM-ABC1234). Empty = no Google tags at all. The container is NOT loaded
// until the visitor accepts measurement in the cookie banner (assets/js/tracking.js loads it); the bootstrap below only
// declares the dataLayer + Consent Mode defaults (everything denied) and the container id, and goes into the public pages
// that carry the cookie banner script - never into the admin.
const GTM_ID = /^GTM-[A-Z0-9]{4,12}$/.test(process.env.GTM_ID || '') ? process.env.GTM_ID : '';
if (process.env.GTM_ID && !GTM_ID) console.error('GTM_ID ignored: expected a container id like GTM-ABC1234');
const GTM_BOOT = GTM_ID
  ? `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied'});window.ERASIGHT_GTM='${GTM_ID}';</script>\n`
  : '';

// Public URL of the site, used for canonical links, Open Graph tags, JSON-LD and sitemap.xml
const SITE_URL = (process.env.SITE_URL || 'https://academy.erasight.net').replace(/\/+$/, '');
// Only posts carrying this WordPress tag are shown on the blog pages. Accepts the tag's slug or its
// name ("Erasight Education" -> erasight-education); WordPress slugs are lowercase with hyphens.
const WP_POST_TAG = (process.env.WP_POST_TAG || 'erasight-education')
  .trim().toLowerCase().replace(/[\s_]+/g, '-');

const STATIC_ALLOW = /^\/([a-zA-Z0-9_.-]+\.html|assets\/|components\/|2\.\s*Official\s*Logos[^/]*\/|favicon\.ico)/;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};

// ---- Twenty CRM -----------------------------------------------------------
async function twenty(method, endpoint, body) {
  const res = await fetch(`${TWENTY_URL}/rest${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${TWENTY_API_KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Twenty ${method} ${endpoint} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

// Response shapes differ slightly between Twenty versions; find the first array / id defensively.
const firstArray = (o) => (Array.isArray(o) ? o : o && typeof o === 'object'
  ? Object.values(o).map(firstArray).find(Boolean) : undefined);
const findId = (o) => (o && typeof o === 'object'
  ? (typeof o.id === 'string' ? o.id : Object.values(o).map(findId).find(Boolean)) : undefined);

// Moodle course id (Twenty course.courseId) -> Twenty course record, cached for 5 minutes.
let courseCache = { at: 0, map: new Map() };
async function courseMap() {
  if (Date.now() - courseCache.at < 5 * 60 * 1000 && courseCache.map.size) return courseCache.map;
  const data = await twenty('GET', '/courses?limit=60');
  const map = new Map();
  for (const c of firstArray(data) || []) {
    if (c.courseId != null) map.set(Number(c.courseId), { id: c.id, name: c.name });
  }
  courseCache = { at: Date.now(), map };
  return map;
}

function normalizePhone(raw) {
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('+84')) d = d.slice(3);
  else if (d.startsWith('84') && d.length >= 11) d = d.slice(2);
  else if (d.startsWith('0')) d = d.slice(1);
  return { primaryPhoneNumber: d, primaryPhoneCountryCode: 'VN', primaryPhoneCallingCode: '+84' };
}

async function enroll({ name, phone, email, courses, utm }) {
  const map = await courseMap();
  const picked = [...new Set(courses.map(Number))].map((id) => map.get(id));
  if (!picked.length || picked.some((c) => !c)) {
    const err = new Error('Unknown course'); err.status = 400; throw err;
  }
  // Everything about the registration lives on the Lead itself (the Lead Course junction is gone):
  // one chip per course in `courseList`, plus the joined names in `requestedItem`.
  const names = picked.map((c) => c.name);
  const lead = await twenty('POST', '/leads', {
    name,
    emails: { primaryEmail: email },
    phones: normalizePhone(phone),
    status: 'NEW',
    courseList: names,
    ...attribution.leadFields({ type: 'course', requestedItem: names.join(' + '), utm }),
  });
  return findId(lead);
}

// ---- HTTP -----------------------------------------------------------------
const hits = new Map(); // "bucket|ip" -> [timestamps]
function rateLimited(ip, bucket = 'enroll', limit = 5, windowMs = 60_000) {
  const key = `${bucket}|${ip}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > limit;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 120_000)) hits.delete(k); }, 10 * 60_000).unref();

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

const send = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

async function handleEnroll(req, res) {
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
  if (rateLimited(ip)) return send(res, 429, { ok: false, error: 'Too many requests' });
  try {
    const b = await readJson(req);
    if (b.website) return send(res, 200, { ok: true }); // honeypot: pretend success to bots
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    const email = String(b.email || '').trim();
    const courses = Array.isArray(b.courses) ? b.courses : [];
    if (!name || name.length > 120 || !/^\+?[\d\s().-]{8,18}$/.test(phone)
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200 || !courses.length || courses.length > 5) {
      return send(res, 400, { ok: false, error: 'Invalid input' });
    }
    if (!TWENTY_URL || !TWENTY_API_KEY) throw new Error('TWENTY_URL / TWENTY_API_KEY not configured');
    await enroll({ name, phone, email, courses, utm: b.utm });
    send(res, 200, { ok: true });
  } catch (e) {
    console.error('enroll failed:', e.message);
    send(res, e.status || 500, { ok: false, error: e.status ? e.message : 'Server error' });
  }
}

// Cache-busting: rewrite local CSS/JS URLs in served HTML to ?v=<content hash>, so an edited file
// always gets a new URL and a stale copy in Cloudflare/the browser can never be reused.
const hashCache = new Map(); // file -> { mtimeMs, hash }
function assetHash(rel) {
  const file = path.join(ROOT, rel);
  try {
    const { mtimeMs } = fs.statSync(file);
    const hit = hashCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.hash;
    const hash = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    hashCache.set(file, { mtimeMs, hash });
    return hash;
  } catch { return null; }
}
function stampAssets(html) {
  if (GTM_BOOT && html.includes('assets/js/tracking.js') && !html.includes('window.ERASIGHT_GTM')) html = html.replace('</head>', GTM_BOOT + '</head>');
  return html.replace(/(["'])(assets\/(?:css|js|images|logos)\/[\w.-]+\.(?:css|js|png|jpg|jpeg|webp|svg))(?:\?v=[^"']*)?\1/g, (m, q, rel) => {
    const h = assetHash(rel);
    return h ? `${q}${rel}?v=${h}${q}` : m;
  });
}

// Send a buffer with ETag / 304 handling and gzip for text. Shared by static files and server-rendered pages.
function respond(req, res, { status = 200, buf, contentType, cacheControl, isText = false, extraHeaders = {} }) {
  const etag = '"' + crypto.createHash('md5').update(buf).digest('hex') + '"';
  if (status === 200 && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'ETag': etag });
    return res.end();
  }
  const headers = { 'Content-Type': contentType, 'Cache-Control': cacheControl, 'ETag': etag, ...extraHeaders };

  // Bật nén Gzip cho text resources (HTML, CSS, JS, SVG, JSON)
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (isText && acceptEncoding.includes('gzip') && buf.length > 256) {
    return zlib.gzip(buf, (zErr, gzipped) => {
      if (!zErr && gzipped) {
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(status, headers);
        res.end(gzipped);
      } else {
        res.writeHead(status, headers);
        res.end(buf);
      }
    });
  }
  res.writeHead(status, headers);
  res.end(buf);
}

function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);

  if (p === '/' || p === '/index.html') {
    res.writeHead(302, { 'Location': '/Homepage' });
    return res.end();
  }
  if (p.toLowerCase() === '/homepage') p = '/index.html';
  else if (p.toLowerCase() === '/admin') p = '/admin.html';
  else if (p.toLowerCase() === '/tai-lieu-ai-admin' || p.toLowerCase() === '/tai-lieu-ai-admin.html') {
    res.writeHead(302, { 'Location': '/admin' });
    return res.end();
  }
  else if (!path.extname(p) && fs.existsSync(path.join(ROOT, p + '.html'))) p = p + '.html';
  // Pretty post URLs: /blog-<post-slug> -> blog-post.html (the page reads the slug from the URL)
  else if (/^\/blog-[A-Za-z0-9%_-]+$/.test(p)) p = '/blog-post.html';
  // Event pages: /su-kien (list) and /su-kien-<slug> (detail) are rendered on the server (events.js)
  else if (/^\/su-kien-[a-z0-9-]+$/.test(p)) p = '/su-kien-chi-tiet.html';

  // Tự động chuyển sang ảnh WebP nếu client hỗ trợ và có file .webp trên đĩa
  let ext = path.extname(p).toLowerCase();
  const acceptHeader = req.headers['accept'] || '';
  if (acceptHeader.includes('image/webp') && (ext === '.png' || ext === '.jpg' || ext === '.jpeg')) {
    const webpCandidate = p.slice(0, -ext.length) + '.webp';
    if (fs.existsSync(path.join(ROOT, webpCandidate))) {
      p = webpCandidate;
      ext = '.webp';
    }
  }

  // Blog pages are rendered on the server (full content in the HTML for crawlers and AI bots)
  if (p === '/blog.html') return blog.list(req, res);
  if (p === '/blog-post.html') {
    const m = decodeURIComponent(new URL(req.url, 'http://x').pathname).match(/^\/blog-([A-Za-z0-9%_-]+)\/?$/);
    return blog.post(req, res, m ? m[1] : null);
  }
  if (p === '/su-kien.html') return events.list(req, res);
  if (p === '/su-kien-chi-tiet.html') {
    const m = decodeURIComponent(new URL(req.url, 'http://x').pathname).match(/^\/su-kien-([a-z0-9-]+)\/?$/);
    if (!m) { res.writeHead(301, { Location: '/su-kien' }); return res.end(); } // the template opened directly
    return events.detail(req, res, m[1]);
  }
  if (p === '/sitemap.xml') return blog.sitemap(req, res);
  if (p === '/robots.txt') return blog.robots(req, res);

  const file = path.join(ROOT, p);
  if (!STATIC_ALLOW.test(p) || !file.startsWith(ROOT + path.sep)) { res.writeHead(404); return res.end('Not found'); }

  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    if (p.endsWith('.html')) buf = Buffer.from(stampAssets(buf.toString('utf8')));

    const isText = /\.(html|css|js|json|svg)$/i.test(p);
    const isImmutable = req.url.includes('?v=') || /\.(webp|png|jpg|jpeg|gif|woff2?|mp4)$/i.test(p);

    const cacheControl = isImmutable
      ? 'public, max-age=31536000, immutable'
      : (isText && !p.endsWith('.html'))
        ? 'public, max-age=86400, stale-while-revalidate=604800'
        : 'public, max-age=0, must-revalidate';

    respond(req, res, { buf, contentType: MIME[ext] || 'application/octet-stream', cacheControl, isText });
  });
}

// ---- WordPress API Proxy --------------------------------------------------
async function handleWpProxy(req, res) {
  if (!WP_API_URL) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'WP_API_URL not configured' }));
  }
  try {
    // Strip /api/wp prefix and forward the rest to WordPress REST API
    const wpPath = req.url.replace(/^\/api\/wp/, '');
    const upstream = `${WP_API_URL}${wpPath}`;
    const wpRes = await fetch(upstream, {
      method: req.method,
      headers: { 'Accept': 'application/json', 'User-Agent': 'ErasightProxy/1.0' },
    });
    const body = await wpRes.text();
    res.writeHead(wpRes.status, {
      'Content-Type': wpRes.headers.get('content-type') || 'application/json',
      'Cache-Control': 'public, max-age=120', // cache 2 min
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
  } catch (e) {
    console.error('WP proxy error:', e.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'WordPress upstream error' }));
  }
}

// ---- Blog (server-side rendered from WordPress) ---------------------------
const blog = require('./blog-ssr')({
  ROOT, WP_API_URL, WP_POST_TAG, SITE_URL, finalize: stampAssets, respond,
  extraSitemap: () => events.sitemapEntries(),
});

const attribution = require('./attribution');

// ---- Document library (admin uploads, gallery, gated downloads) -----------
// The MCP server (mcp.js) calls the admin APIs over loopback with a random per-process secret, accepted as "admin".
const MCP_INTERNAL = crypto.randomBytes(24).toString('hex');
const internalOk = (req) => {
  const got = String(req.headers['x-mcp-internal'] || '');
  return got.length === MCP_INTERNAL.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(MCP_INTERNAL));
};
const documents = require('./documents')({
  twenty, leadFields: attribution.leadFields, normalizePhone, send, readJson, rateLimited,
  twentyReady: () => !!(TWENTY_URL && TWENTY_API_KEY), isInternal: internalOk,
});

// ---- Showcase library (admin student project uploads) ---------------------
const showcases = require('./showcases')({
  send, readJson, rateLimited, isAdmin: documents.isAdmin,
});

// ---- Events (admin-managed listing, per-event pages, on-site registration -> CRM lead) ----
// The MCP server (mcp.js) calls the events admin API over loopback with a random per-process secret, accepted here as "admin".
const eventsAdmin = (req) => internalOk(req) || documents.isAdmin(req);
const events = require('./events')({
  ROOT, SITE_URL, finalize: stampAssets, respond, twenty, normalizePhone, send, readJson, rateLimited,
  twentyReady: () => !!(TWENTY_URL && TWENTY_API_KEY), isAdmin: eventsAdmin,
});

// ---- Link shortener for UTM links (/s/<code> -> destination with its utm_* tags; admin API under /api/admin/short-links) ----
const shortLinks = require('./short-links')({
  DATA_DIR: process.env.DATA_DIR || path.join(__dirname, 'data'), SITE_URL, send, readJson, rateLimited, isAdmin: eventsAdmin,
});

// ---- Full DATA_DIR backup & restore (admin-only, live in-memory reload) ----
const backup = require('./backup')({
  DATA_DIR: process.env.DATA_DIR || path.join(__dirname, 'data'),
  send, readJson, isAdmin: eventsAdmin,
  reloadAll: () => { documents.reload(); showcases.reload(); events.reload(); shortLinks.reload(); },
});

// ---- MCP server for the admin end (events + scheduled emails); off unless MCP_TOKEN is set ----
const mcp = require('./mcp')({ PORT, SITE: SITE_URL, INTERNAL: MCP_INTERNAL, rateLimited, send, readJson });

http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/mcp' || pathname === '/mcp/') return mcp.handle(req, res, pathname).catch((e) => { console.error('mcp error:', e); if (!res.headersSent) send(res, 500, { error: 'Server error' }); else res.end(); });
  if (pathname.startsWith('/s/') || pathname === '/api/admin/short-links' || pathname.startsWith('/api/admin/short-links/')) return shortLinks.handle(req, res, pathname);
  if (pathname.startsWith('/api/showcases') || pathname.startsWith('/api/admin/showcases')) return showcases.handle(req, res, pathname);
  if (pathname.startsWith('/khao-sat/') || pathname.startsWith('/api/survey/') || pathname.startsWith('/api/admin/surveys')) return events.handle(req, res, pathname);
  if (pathname.startsWith('/api/events') || pathname.startsWith('/api/email-images/') || pathname.startsWith('/api/admin/events') || pathname.startsWith('/api/workflow/') || pathname === '/huy-dang-ky-email') return events.handle(req, res, pathname);
  if (pathname === '/api/admin/backup' || pathname.startsWith('/api/admin/backup/')) return backup.handle(req, res, pathname);
  if (pathname.startsWith('/api/documents') || pathname.startsWith('/api/admin')) return documents.handle(req, res, pathname);
  if (pathname === '/api/enroll' && req.method === 'POST') return handleEnroll(req, res);
  if (pathname === '/api/blog-config' && req.method === 'GET') return send(res, 200, { tag: WP_POST_TAG });
  if (pathname.startsWith('/api/wp') && (req.method === 'GET' || req.method === 'HEAD')) return handleWpProxy(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res);
}).listen(PORT, () => console.log(`Listening on :${PORT}`));
