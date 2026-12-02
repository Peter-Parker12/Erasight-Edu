#!/usr/bin/env node
// Standalone CLI Backup & Restore for Erasight Academy DATA_DIR (zero dependencies).
// Usage:
//   node tools/backup-data.js backup [targetDir]
//   node tools/backup-data.js restore <backupDir> [--yes]
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));

const META_FILES = [
  'documents.json',
  'showcases.json',
  'events.json',
  'short-links.json',
  'email-optout.json',
  'event-registrations.jsonl',
  'survey-responses.jsonl',
  'email-ledger.jsonl',
  'send-log.jsonl',
  'failed-leads.jsonl',
];

const RESOURCE_FOLDERS = ['files', 'covers', 'showcases', 'events', 'email-images'];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function writeAtomic(filePath, bufOrStr) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, bufOrStr);
  fs.renameSync(tmp, filePath);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function countJsonSafe(filePath, getter) {
  try {
    const val = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return getter(val);
  } catch {
    return 0;
  }
}

function cmdBackup(targetArg) {
  if (!fs.existsSync(DATA_DIR)) {
    console.error(`ERROR: DATA_DIR not found: ${DATA_DIR}`);
    process.exit(1);
  }

  const destDir = targetArg
    ? path.resolve(targetArg)
    : path.join(ROOT, 'backups', `erasight-backup-${timestamp()}`);

  fs.mkdirSync(destDir, { recursive: true });

  const manifest = {
    version: 1,
    app: 'erasight-academy-cli',
    createdAt: new Date().toISOString(),
    dataDir: DATA_DIR,
    counts: {
      documents: countJsonSafe(path.join(DATA_DIR, 'documents.json'), (v) => (Array.isArray(v) ? v.length : 0)),
      showcases: countJsonSafe(path.join(DATA_DIR, 'showcases.json'), (v) => (Array.isArray(v) ? v.length : 0)),
      events: countJsonSafe(path.join(DATA_DIR, 'events.json'), (v) => (Array.isArray(v) ? v.length : 0)),
      shortLinks: countJsonSafe(path.join(DATA_DIR, 'short-links.json'), (v) => (Array.isArray(v?.links) ? v.links.length : 0)),
      files: 0,
      totalBytes: 0,
    },
    metaFiles: [],
    resourceFiles: [],
  };

  for (const name of META_FILES) {
    const src = path.join(DATA_DIR, name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destDir, name);
    fs.copyFileSync(src, dst);
    const st = fs.statSync(src);
    manifest.metaFiles.push({
      path: name,
      size: st.size,
      sha256: sha256File(src),
    });
  }

  for (const folder of RESOURCE_FOLDERS) {
    const srcDir = path.join(DATA_DIR, folder);
    if (!fs.existsSync(srcDir)) continue;
    const dstDir = path.join(destDir, folder);
    fs.mkdirSync(dstDir, { recursive: true });
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.name.endsWith('.tmp') || ent.name === '.emptyFolderPlaceholder') continue;
      const srcFile = path.join(srcDir, ent.name);
      const dstFile = path.join(dstDir, ent.name);
      fs.copyFileSync(srcFile, dstFile);
      const st = fs.statSync(srcFile);
      manifest.counts.files += 1;
      manifest.counts.totalBytes += st.size;
      manifest.resourceFiles.push({
        path: `${folder}/${ent.name}`,
        size: st.size,
        sha256: sha256File(srcFile),
      });
    }
  }

  writeAtomic(path.join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Backup created: ${destDir}`);
  console.log(`  Metadata files : ${manifest.metaFiles.length}`);
  console.log(`  Resource files : ${manifest.counts.files} (${manifest.counts.totalBytes} bytes)`);
  console.log(`  Counts         : docs=${manifest.counts.documents}, showcases=${manifest.counts.showcases}, events=${manifest.counts.events}, shortLinks=${manifest.counts.shortLinks}`);
}

function cmdRestore(backupArg, forceYes) {
  if (!backupArg) {
    console.error('ERROR: Missing <backupDir>. Usage: node tools/backup-data.js restore <backupDir> --yes');
    process.exit(1);
  }
  const srcDir = path.resolve(backupArg);
  const manifestPath = path.join(srcDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`ERROR: Invalid backup folder (manifest.json not found in ${srcDir})`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  // Verify checksums before restoring
  for (const item of [...(manifest.metaFiles || []), ...(manifest.resourceFiles || [])]) {
    const rel = String(item.path || '').replace(/\\/g, '/');
    if (!rel || rel.includes('..')) {
      console.error(`ERROR: Unsafe path in manifest: ${rel}`);
      process.exit(1);
    }
    const fpath = path.join(srcDir, rel);
    if (!fs.existsSync(fpath)) {
      console.error(`ERROR: Missing file listed in manifest: ${fpath}`);
      process.exit(1);
    }
    if (item.sha256 && sha256File(fpath) !== item.sha256) {
      console.error(`ERROR: Checksum mismatch for ${rel}`);
      process.exit(1);
    }
  }

  if (!forceYes) {
    console.log(`Backup verified (${manifest.createdAt}):`);
    console.log(`  Meta files     : ${(manifest.metaFiles || []).length}`);
    console.log(`  Resource files : ${(manifest.resourceFiles || []).length}`);
    console.log('Re-run with --yes to restore into DATA_DIR:', DATA_DIR);
    process.exit(0);
  }

  // Create safety pre-restore copy in DATA_DIR/_backups/cli-pre-restore-<stamp>
  const safetyDir = path.join(DATA_DIR, '_backups', `cli-pre-restore-${timestamp()}`);
  fs.mkdirSync(safetyDir, { recursive: true });
  for (const name of META_FILES) {
    const cur = path.join(DATA_DIR, name);
    if (fs.existsSync(cur)) fs.copyFileSync(cur, path.join(safetyDir, name));
  }
  for (const folder of RESOURCE_FOLDERS) {
    const curDir = path.join(DATA_DIR, folder);
    if (!fs.existsSync(curDir)) continue;
    const dstDir = path.join(safetyDir, folder);
    fs.mkdirSync(dstDir, { recursive: true });
    for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
      if (ent.isFile() && !ent.name.endsWith('.tmp')) {
        fs.copyFileSync(path.join(curDir, ent.name), path.join(dstDir, ent.name));
      }
    }
  }

  // Restore atomically
  for (const item of manifest.metaFiles || []) {
    const buf = fs.readFileSync(path.join(srcDir, item.path));
    writeAtomic(path.join(DATA_DIR, item.path), buf);
  }
  for (const item of manifest.resourceFiles || []) {
    const buf = fs.readFileSync(path.join(srcDir, item.path));
    writeAtomic(path.join(DATA_DIR, item.path), buf);
  }

  console.log(`Restore complete into ${DATA_DIR}`);
  console.log(`Safety pre-restore copy saved at: ${safetyDir}`);
  console.log('Note: If running server.js separately, restart it or use /admin -> Restore to reload in-memory caches.');
}

const [, , cmd, arg1, ...rest] = process.argv;
const hasYes = rest.includes('--yes') || arg1 === '--yes';
if (cmd === 'backup') {
  cmdBackup(arg1);
} else if (cmd === 'restore') {
  cmdRestore(arg1, hasYes);
} else {
  console.log('Usage:');
  console.log('  node tools/backup-data.js backup [targetDir]');
  console.log('  node tools/backup-data.js restore <backupDir> [--yes]');
  process.exit(cmd ? 1 : 0);
}
