// File storage for admin uploads (document files and cover images).
//   STORAGE_BACKEND=local (default)  files live in DATA_DIR/<folder>/<name>, as before.
//   STORAGE_BACKEND=s3               files live in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, ...).
// Keys look like "files/<id>.pdf" or "covers/<id>.png" in both backends.
// Zero dependencies: S3 requests are signed with AWS Signature Version 4 using node:crypto.
//
// S3 env: S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT (optional).
//   Default endpoint https://s3.<region>.amazonaws.com. Path-style URLs: <endpoint>/<bucket>/<key>.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// SigV4 wants RFC 3986 encoding (also escapes !'()*), identical in the URL and in the signature.
const encSeg = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p) => p.split('/').map(encSeg).join('/');

// Keys come from the server (<hex id>.<known ext>), but refuse anything that could escape a folder anyway.
function checkKey(key) {
  if (typeof key !== 'string' || !/^[a-z]+\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/.test(key)) throw new Error('Bad storage key: ' + key);
  return key;
}

function readAll(stream) {
  return new Promise((resolve) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', () => resolve(''));
  });
}

// ---- Local disk --------------------------------------------------------------
function localBackend(dataDir) {
  const root = path.resolve(dataDir);
  const at = (key) => path.join(root, checkKey(key));
  return {
    name: 'local',
    async put(key, filePath) {
      const dest = at(key);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(filePath, dest);
    },
    async get(key) {
      const p = at(key);
      if (!fs.existsSync(p)) return null;
      return { stream: fs.createReadStream(p), size: fs.statSync(p).size };
    },
    async remove(key) { await fs.promises.unlink(at(key)).catch(() => {}); },
  };
}

// ---- S3 (AWS Signature Version 4) --------------------------------------------
// Returns the headers to send (host, x-amz-date, x-amz-content-sha256, authorization) for one S3 request.
// Pure function, so it can be checked against AWS's published examples.
function signV4({ method, host, uriPath, headers = {}, payloadHash, amzDate, region, accessKeyId, secret }) {
  const date = amzDate.slice(0, 8);
  const h = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v);
  const names = Object.keys(h).sort();
  const canonicalHeaders = names.map((n) => `${n}:${h[n].trim()}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, uriPath, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + secret, date), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  h.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return h;
}

function s3Backend(cfg) {
  const endpoint = new URL(cfg.endpoint);
  const transport = endpoint.protocol === 'http:' ? http : https;
  const basePath = endpoint.pathname.replace(/\/+$/, '') + '/' + encSeg(cfg.bucket);

  // Sends one signed request. `body` is an optional readable stream; `payloadHash` is UNSIGNED-PAYLOAD for streams.
  function request(method, key, { headers = {}, body = null, payloadHash = sha256Hex('') } = {}) {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20150830T123600Z
    const uriPath = basePath + '/' + encPath(checkKey(key));
    const h = signV4({
      method, host: endpoint.host, uriPath, headers, payloadHash, amzDate,
      region: cfg.region, accessKeyId: cfg.accessKeyId, secret: cfg.secret,
    });

    return new Promise((resolve, reject) => {
      const req = transport.request({
        protocol: endpoint.protocol, hostname: endpoint.hostname,
        port: endpoint.port || undefined, path: uriPath, method, headers: h,
      }, resolve);
      req.on('error', reject);
      if (body) { body.on('error', (e) => req.destroy(e)); body.pipe(req); } else req.end();
    });
  }

  async function expectOk(res, what, okCodes = [200, 204]) {
    if (okCodes.includes(res.statusCode)) { res.resume(); return; }
    const msg = await readAll(res);
    throw new Error(`S3 ${what} -> ${res.statusCode} ${msg.slice(0, 300)}`);
  }

  return {
    name: 's3',
    async put(key, filePath, contentType) {
      const size = (await fs.promises.stat(filePath)).size;
      const res = await request('PUT', key, {
        payloadHash: 'UNSIGNED-PAYLOAD',
        headers: { 'content-type': contentType || 'application/octet-stream', 'content-length': size },
        body: fs.createReadStream(filePath),
      });
      await expectOk(res, `PUT ${key}`);
    },
    async get(key) {
      const res = await request('GET', key);
      if (res.statusCode === 404) { res.resume(); return null; }
      if (res.statusCode !== 200) { await expectOk(res, `GET ${key}`); }
      return { stream: res, size: Number(res.headers['content-length']) || 0 };
    },
    async remove(key) {
      const res = await request('DELETE', key);
      await expectOk(res, `DELETE ${key}`, [200, 204, 404]);
    },
  };
}

function createStorage({ dataDir, env = process.env }) {
  const backend = String(env.STORAGE_BACKEND || 'local').trim().toLowerCase();
  if (backend === 'local') return localBackend(dataDir);
  if (backend === 's3') {
    const cfg = {
      bucket: env.S3_BUCKET, region: env.S3_REGION,
      accessKeyId: env.S3_ACCESS_KEY_ID, secret: env.S3_SECRET_ACCESS_KEY,
      endpoint: env.S3_ENDPOINT || (env.S3_REGION ? `https://s3.${env.S3_REGION}.amazonaws.com` : ''),
    };
    const missing = ['bucket', 'region', 'accessKeyId', 'secret'].filter((k) => !cfg[k]);
    if (missing.length) throw new Error('STORAGE_BACKEND=s3 needs: ' + missing.join(', '));
    return s3Backend(cfg);
  }
  throw new Error('Unknown STORAGE_BACKEND "' + backend + '" (use local or s3)');
}

// Copies everything from DATA_DIR/<folder>/ into the S3 bucket under the same keys. Safe to re-run (overwrites).
async function migrateLocalToS3(dataDir, store, folders = ['files', 'covers']) {
  let copied = 0;
  for (const folder of folders) {
    const dir = path.join(path.resolve(dataDir), folder);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.tmp')) continue;
      const file = path.join(dir, name);
      if (!fs.statSync(file).isFile()) continue;
      const ext = path.extname(name).slice(1).toLowerCase();
      const mime = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[ext] || 'application/octet-stream';
      await store.put(`${folder}/${name}`, file, mime);
      copied++;
    }
  }
  return copied;
}

module.exports = { createStorage, migrateLocalToS3, signV4, sha256Hex, encPath };

// CLI: DATA_DIR=... STORAGE_BACKEND=s3 S3_... node storage.js migrate
if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  if (process.argv[2] !== 'migrate') { console.log('Usage: node storage.js migrate'); process.exit(1); }
  const store = createStorage({ dataDir, env: Object.assign({}, process.env, { STORAGE_BACKEND: 's3' }) });
  migrateLocalToS3(dataDir, store)
    .then((n) => console.log(`Copied ${n} files from ${dataDir} to s3://${process.env.S3_BUCKET}`))
    .catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
}
