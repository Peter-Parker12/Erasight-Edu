// Full data & resource backup / restore for /admin (zero dependencies).
// Covers all DATA_DIR JSON metadata, JSONL logs, and binary resource folders:
//   files/, covers/, showcases/, events/, email-images/
// Excludes WordPress headless blog posts (stored externally) and DATA_DIR/_backups/.
//
// Admin routes (all require admin session; non-GET requires X-Requested-With: erasight-admin):
//   GET  /api/admin/backup                    full payload (meta, data, logs, files, history)
//   POST /api/admin/backup                    actions: log, delete-log, restore (calls reloadAll)
//   GET  /api/admin/backup/file?path=<rel>    stream one resource file from DATA_DIR
//   PUT  /api/admin/backup/file?path=<rel>    upload/overwrite one resource file atomically (<= 100 MB)
//   GET  /api/admin/backup/archive/:name      download stored archive/snapshot from _backups/
//   PUT  /api/admin/backup/archive/:id        upload archive (.zip/.json) to _backups/ (<= 150 MB)
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALLOWED_FOLDERS = new Set(['files', 'covers', 'showcases', 'events', 'email-images']);
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;
const MAX_HISTORY = 50;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

module.exports = function init({ DATA_DIR, send, readJson, isAdmin, reloadAll }) {
  const ROOT = path.resolve(DATA_DIR);
  const BACKUP_DIR = path.join(ROOT, '_backups');
  const HISTORY_FILE = path.join(BACKUP_DIR, 'backup-history.json');

  const JSON_FILES = {
    documents: { file: 'documents.json', fallback: [] },
    showcases: { file: 'showcases.json', fallback: [] },
    events: { file: 'events.json', fallback: [] },
    shortLinks: { file: 'short-links.json', fallback: { links: [] } },
    emailOptOut: { file: 'email-optout.json', fallback: { emails: {} } },
  };

  const JSONL_FILES = {
    eventRegistrations: 'event-registrations.jsonl',
    surveyResponses: 'survey-responses.jsonl',
    emailLedger: 'email-ledger.jsonl',
    sendLog: 'send-log.jsonl',
    failedLeads: 'failed-leads.jsonl',
  };

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  for (const folder of ALLOWED_FOLDERS) {
    fs.mkdirSync(path.join(ROOT, folder), { recursive: true });
  }

  const fail = (status, error) => Object.assign(new Error(error), { status });

  function writeAtomic(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, typeof content === 'string' ? 'utf8' : undefined);
    fs.renameSync(tmp, filePath);
  }

  function readJsonSafe(filePath, fallback) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed !== null && parsed !== undefined ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function readTextSafe(filePath) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return '';
    }
  }

  function countLines(text) {
    if (!text) return 0;
    let n = 0;
    for (const line of String(text).split(/\r?\n/)) {
      if (line.trim()) n++;
    }
    return n;
  }

  function sanitizeResourcePath(raw) {
    const clean = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!clean || clean.length > 240) return null;
    if (clean.includes('..') || /[\x00-\x1f<>:"|?*]/.test(clean)) return null;
    const parts = clean.split('/');
    if (parts.length !== 2) return null;
    const [folder, name] = parts;
    if (!ALLOWED_FOLDERS.has(folder)) return null;
    if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === '.' || name === '..') return null;
    const baseDir = path.resolve(ROOT, folder);
    const fullPath = path.resolve(baseDir, name);
    if (!fullPath.startsWith(baseDir + path.sep)) return null;
    return { pathname: `${folder}/${name}`, folder, name, fullPath };
  }

  function sanitizeArchiveName(raw) {
    const clean = String(raw || '').trim();
    if (!/^(snapshot|archive|pre-restore)-[a-zA-Z0-9_-]{1,64}\.(json|zip)$/.test(clean)) return null;
    const fullPath = path.resolve(BACKUP_DIR, clean);
    if (!fullPath.startsWith(path.resolve(BACKUP_DIR) + path.sep)) return null;
    return { name: clean, fullPath };
  }

  function listAllFiles() {
    const list = [];
    for (const folder of ALLOWED_FOLDERS) {
      const dir = path.join(ROOT, folder);
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || ent.name.endsWith('.tmp') || ent.name === '.emptyFolderPlaceholder') continue;
        const full = path.join(dir, ent.name);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        const pathname = `${folder}/${ent.name}`;
        const ext = path.extname(ent.name).slice(1).toLowerCase();
        list.push({
          pathname,
          folder,
          name: ent.name,
          ext: ext.toUpperCase() || 'FILE',
          size: st.size,
          updatedAt: st.mtime.toISOString(),
          url: `/api/admin/backup/file?path=${encodeURIComponent(pathname)}`,
        });
      }
    }
    return list.sort((a, b) => a.pathname.localeCompare(b.pathname));
  }

  function captureLiveSnapshotData() {
    const documents = readJsonSafe(path.join(ROOT, JSON_FILES.documents.file), JSON_FILES.documents.fallback);
    const showcases = readJsonSafe(path.join(ROOT, JSON_FILES.showcases.file), JSON_FILES.showcases.fallback);
    const events = readJsonSafe(path.join(ROOT, JSON_FILES.events.file), JSON_FILES.events.fallback);
    const shortLinks = readJsonSafe(path.join(ROOT, JSON_FILES.shortLinks.file), JSON_FILES.shortLinks.fallback);
    const emailOptOut = readJsonSafe(path.join(ROOT, JSON_FILES.emailOptOut.file), JSON_FILES.emailOptOut.fallback);

    const logs = {};
    for (const [k, fname] of Object.entries(JSONL_FILES)) {
      logs[k] = readTextSafe(path.join(ROOT, fname));
    }

    return {
      data: {
        documents: Array.isArray(documents) ? documents : [],
        showcases: Array.isArray(showcases) ? showcases : [],
        events: Array.isArray(events) ? events : [],
        shortLinks: shortLinks && typeof shortLinks === 'object' ? shortLinks : { links: [] },
        emailOptOut: emailOptOut && typeof emailOptOut === 'object' ? emailOptOut : { emails: {} },
      },
      logs,
    };
  }

  function buildFullPayload() {
    const snap = captureLiveSnapshotData();
    const files = listAllFiles();
    const history = getHistory();
    const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
    const linksArr = Array.isArray(snap.data.shortLinks.links) ? snap.data.shortLinks.links : [];

    return {
      ok: true,
      meta: {
        version: 1,
        app: 'erasight-academy-admin',
        exportedAt: new Date().toISOString(),
        notes: 'Blog posts live in headless WordPress and are not included in DATA_DIR backups.',
        counts: {
          documents: snap.data.documents.length,
          showcases: snap.data.showcases.length,
          events: snap.data.events.length,
          shortLinks: linksArr.length,
          registrations: countLines(snap.logs.eventRegistrations),
          surveyResponses: countLines(snap.logs.surveyResponses),
          failedLeads: countLines(snap.logs.failedLeads),
          files: files.length,
          totalBytes,
        },
      },
      data: snap.data,
      logs: snap.logs,
      files,
      history,
    };
  }

  function getHistory() {
    const raw = readJsonSafe(HISTORY_FILE, { items: [] });
    return raw && Array.isArray(raw.items) ? raw.items : [];
  }

  function saveHistory(items) {
    const trimmed = Array.isArray(items) ? items.slice(0, MAX_HISTORY) : [];
    writeAtomic(HISTORY_FILE, JSON.stringify({ items: trimmed }, null, 2));
    return trimmed;
  }

  function receiveRawStream(req, targetPath, maxBytes) {
    return new Promise((resolve, reject) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const tmp = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const lenHeader = Number(req.headers['content-length'] || 0);
      if (lenHeader > maxBytes) {
        req.resume();
        return reject(fail(413, `File vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))} MB`));
      }
      const ws = fs.createWriteStream(tmp);
      let size = 0;
      let done = false;
      const cleanup = (err) => {
        if (done) return;
        done = true;
        ws.destroy();
        fs.unlink(tmp, () => {});
        reject(err);
      };
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          cleanup(fail(413, `File vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))} MB`));
          return;
        }
        if (!ws.write(chunk)) {
          req.pause();
          ws.once('drain', () => req.resume());
        }
      });
      req.on('aborted', () => cleanup(fail(400, 'Upload bị ngắt giữa chừng')));
      req.on('error', cleanup);
      ws.on('error', cleanup);
      req.on('end', () => {
        if (done) return;
        ws.end(() => {
          if (done) return;
          try {
            fs.renameSync(tmp, targetPath);
            done = true;
            resolve(size);
          } catch (e) {
            cleanup(e);
          }
        });
      });
    });
  }

  function streamFile(req, res, filePath, { contentType = 'application/octet-stream', downloadName = '' } = {}) {
    if (!fs.existsSync(filePath)) return send(res, 404, { error: 'Not found' });
    const st = fs.statSync(filePath);
    const headers = {
      'Content-Type': contentType,
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (downloadName) {
      const safeName = String(downloadName).replace(/[^a-zA-Z0-9._-]/g, '_');
      headers['Content-Disposition'] = `attachment; filename="${safeName}"`;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  }

  async function handle(req, res, pathname) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAdmin(req)) return send(res, 401, { error: 'Login required' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-requested-with'] !== 'erasight-admin') {
      return send(res, 403, { error: 'Bad request' });
    }

    try {
      const u = new URL(req.url, 'http://x');

      // 1. GET/PUT /api/admin/backup/file?path=<folder>/<filename>
      if (pathname === '/api/admin/backup/file') {
        const info = sanitizeResourcePath(u.searchParams.get('path'));
        if (!info) return send(res, 400, { error: 'Đường dẫn file tài nguyên không hợp lệ' });
        if (req.method === 'GET' || req.method === 'HEAD') {
          return streamFile(req, res, info.fullPath);
        }
        if (req.method === 'PUT') {
          const size = await receiveRawStream(req, info.fullPath, MAX_FILE_BYTES);
          return send(res, 200, { ok: true, pathname: info.pathname, size });
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      // 2. GET /api/admin/backup/archive/:name
      const arcGetMatch = pathname.match(/^\/api\/admin\/backup\/archive\/([a-zA-Z0-9._-]+)$/);
      if (arcGetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const arc = sanitizeArchiveName(arcGetMatch[1]);
        if (!arc) return send(res, 400, { error: 'Tên file backup không hợp lệ' });
        const ct = arc.name.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/zip';
        const dl = u.searchParams.get('download') === '1' ? arc.name : '';
        return streamFile(req, res, arc.fullPath, { contentType: ct, downloadName: dl });
      }

      // 3. PUT /api/admin/backup/archive/:id?ext=zip|json
      const arcPutMatch = pathname.match(/^\/api\/admin\/backup\/archive\/([a-zA-Z0-9_-]{1,64})$/);
      if (arcPutMatch && req.method === 'PUT') {
        const ext = u.searchParams.get('ext') === 'json' ? 'json' : 'zip';
        const name = `archive-${arcPutMatch[1]}.${ext}`;
        const arc = sanitizeArchiveName(name);
        if (!arc) return send(res, 400, { error: 'ID backup không hợp lệ' });
        const size = await receiveRawStream(req, arc.fullPath, MAX_ARCHIVE_BYTES);
        return send(res, 200, {
          ok: true,
          name: arc.name,
          size,
          url: `/api/admin/backup/archive/${arc.name}`,
        });
      }

      // 4. GET /api/admin/backup
      if (pathname === '/api/admin/backup' && req.method === 'GET') {
        return send(res, 200, buildFullPayload());
      }

      // 5. POST /api/admin/backup (log | delete-log | restore)
      if (pathname === '/api/admin/backup' && req.method === 'POST') {
        const body = await readJson(req, MAX_SNAPSHOT_BYTES);
        if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid payload' });

        if (body.action === 'log') {
          const entry = body.entry && typeof body.entry === 'object' ? body.entry : null;
          if (!entry || !entry.id) return send(res, 400, { error: 'Missing backup log entry id' });

          const cleanId = String(entry.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
          if (!cleanId) return send(res, 400, { error: 'Invalid backup log entry id' });

          const allowedStatus = new Set(['running', 'success', 'partial', 'failed']);
          const allowedType = new Set(['zip', 'json', 'restore']);

          let snapshotUrl = typeof entry.snapshotUrl === 'string' ? entry.snapshotUrl.slice(0, 500) : '';
          let archiveUrl = typeof entry.archiveUrl === 'string' ? entry.archiveUrl.slice(0, 500) : '';
          let rollbackUrl = typeof entry.rollbackUrl === 'string' ? entry.rollbackUrl.slice(0, 500) : '';

          if (body.saveServerSnapshot && body.snapshotData && typeof body.snapshotData === 'object') {
            try {
              const jsonStr = JSON.stringify(body.snapshotData, null, 2);
              if (Buffer.byteLength(jsonStr, 'utf8') <= MAX_SNAPSHOT_BYTES) {
                const snapName = `snapshot-${cleanId}.json`;
                writeAtomic(path.join(BACKUP_DIR, snapName), jsonStr);
                snapshotUrl = `/api/admin/backup/archive/${snapName}`;
              }
            } catch {
              // Best-effort snapshot
            }
          }

          if (body.savePreRestoreSnapshot) {
            try {
              const cur = captureLiveSnapshotData();
              const prePkg = {
                meta: {
                  version: 1,
                  app: 'erasight-academy-admin',
                  exportedAt: new Date().toISOString(),
                  kind: 'pre-restore-rollback',
                },
                data: cur.data,
                logs: cur.logs,
              };
              const preStr = JSON.stringify(prePkg, null, 2);
              if (Buffer.byteLength(preStr, 'utf8') <= MAX_SNAPSHOT_BYTES) {
                const preName = `pre-restore-${cleanId}.json`;
                writeAtomic(path.join(BACKUP_DIR, preName), preStr);
                rollbackUrl = `/api/admin/backup/archive/${preName}`;
              }
            } catch {
              // Best-effort rollback snapshot
            }
          }

          const logs = getHistory();
          const prev = logs.find((x) => x.id === cleanId) || {};
          const nextEntry = {
            id: cleanId,
            type: allowedType.has(entry.type) ? entry.type : (prev.type || 'zip'),
            status: allowedStatus.has(entry.status) ? entry.status : (prev.status || 'running'),
            startedAt: entry.startedAt || prev.startedAt || new Date().toISOString(),
            finishedAt: entry.finishedAt || (entry.status && entry.status !== 'running' ? new Date().toISOString() : prev.finishedAt || ''),
            durationMs: Number.isFinite(Number(entry.durationMs)) ? Number(entry.durationMs) : (prev.durationMs || 0),
            fileName: String(entry.fileName || prev.fileName || '').slice(0, 180),
            sizeBytes: Number.isFinite(Number(entry.sizeBytes)) ? Number(entry.sizeBytes) : (prev.sizeBytes || 0),
            counts: entry.counts && typeof entry.counts === 'object' ? entry.counts : (prev.counts || {}),
            errors: Array.isArray(entry.errors) ? entry.errors.map((e) => String(e).slice(0, 260)).slice(0, 30) : (prev.errors || []),
            note: String(entry.note || prev.note || '').slice(0, 300),
            snapshotUrl: snapshotUrl || prev.snapshotUrl || '',
            archiveUrl: archiveUrl || prev.archiveUrl || '',
            rollbackUrl: rollbackUrl || prev.rollbackUrl || '',
          };

          const filtered = logs.filter((x) => x.id !== cleanId);
          const saved = saveHistory([nextEntry, ...filtered]);
          return send(res, 200, { ok: true, entry: nextEntry, history: saved });
        }

        if (body.action === 'delete-log') {
          const cleanId = String(body.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
          if (!cleanId) return send(res, 400, { error: 'Missing log id' });
          const logs = getHistory();
          const saved = saveHistory(logs.filter((x) => x.id !== cleanId));
          for (const fname of [`snapshot-${cleanId}.json`, `archive-${cleanId}.zip`, `archive-${cleanId}.json`, `pre-restore-${cleanId}.json`]) {
            fs.unlink(path.join(BACKUP_DIR, fname), () => {});
          }
          return send(res, 200, { ok: true, history: saved });
        }

        if (body.action === 'restore') {
          const incomingData = body.data && typeof body.data === 'object' ? body.data : {};
          const incomingLogs = body.logs && typeof body.logs === 'object' ? body.logs : {};

          // Validate shapes before touching disk
          if (body.restoreDocs && !Array.isArray(incomingData.documents)) {
            return send(res, 400, { error: 'Dữ liệu documents trong bản backup không hợp lệ (cần mảng)' });
          }
          if (body.restoreShowcases && !Array.isArray(incomingData.showcases)) {
            return send(res, 400, { error: 'Dữ liệu showcases trong bản backup không hợp lệ (cần mảng)' });
          }
          if (body.restoreEvents && !Array.isArray(incomingData.events)) {
            return send(res, 400, { error: 'Dữ liệu events trong bản backup không hợp lệ (cần mảng)' });
          }
          if (body.restoreShortLinks && (!incomingData.shortLinks || !Array.isArray(incomingData.shortLinks.links))) {
            return send(res, 400, { error: 'Dữ liệu shortLinks trong bản backup không hợp lệ' });
          }

          const restored = { documents: false, showcases: false, events: false, shortLinks: false, logs: false };

          if (body.restoreDocs) {
            writeAtomic(path.join(ROOT, JSON_FILES.documents.file), JSON.stringify(incomingData.documents, null, 2));
            restored.documents = true;
          }
          if (body.restoreShowcases) {
            writeAtomic(path.join(ROOT, JSON_FILES.showcases.file), JSON.stringify(incomingData.showcases, null, 2));
            restored.showcases = true;
          }
          if (body.restoreEvents) {
            writeAtomic(path.join(ROOT, JSON_FILES.events.file), JSON.stringify(incomingData.events, null, 2));
            if (incomingData.emailOptOut && typeof incomingData.emailOptOut === 'object') {
              writeAtomic(path.join(ROOT, JSON_FILES.emailOptOut.file), JSON.stringify(incomingData.emailOptOut, null, 2));
            }
            restored.events = true;
          }
          if (body.restoreShortLinks) {
            writeAtomic(path.join(ROOT, JSON_FILES.shortLinks.file), JSON.stringify(incomingData.shortLinks, null, 1));
            restored.shortLinks = true;
          }
          if (body.restoreLogs) {
            for (const [k, fname] of Object.entries(JSONL_FILES)) {
              if (typeof incomingLogs[k] === 'string') {
                writeAtomic(path.join(ROOT, fname), incomingLogs[k]);
              }
            }
            restored.logs = true;
          }

          if (typeof reloadAll === 'function') reloadAll();
          return send(res, 200, { ok: true, restored });
        }

        return send(res, 400, { error: 'Unknown backup action' });
      }

      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (!e.status) console.error('backup error:', e);
      if (res.headersSent) return res.end();
      send(res, e.status || 500, { ok: false, error: e.status ? e.message : 'Server error' });
    }
  }

  return { handle };
};
