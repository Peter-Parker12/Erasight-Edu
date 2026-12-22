// General outgoing email: lead created in the CRM, material downloaded, event registered.
// One sender for all three, configured in the admin "Email chung" section (independent of the per-event emails).
//   - Settings (sender account, CC list, templates) live in DATA_DIR/outbound-settings.json. The SMTP password is encrypted.
//   - Each message is queued in DATA_DIR/outbound-log.jsonl and sent by a worker; failed sends are retried.
//   - CC: every message is copied to the CC list (team addresses), except to the recipient themselves.
// Zero dependencies. Uses mail-smtp.js for the SMTP conversation.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mailSmtp = require('./mail-smtp');
const emailHtml = require('./email-html');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TEMPLATE_KEYS = ['lead', 'material', 'event_registration'];
const TEMPLATE_NAMES = { lead: 'Đăng ký khoá học (tạo lead)', material: 'Tải tài liệu', event_registration: 'Đăng ký sự kiện' };
const MAX_ATTEMPTS = 5;
const RETRY_MIN = [1, 5, 15, 60]; // minutes between attempts

const DEFAULT_TEMPLATES = {
  lead: {
    enabled: true,
    subject: 'Erasight Academy đã nhận phiếu giữ chỗ: {{item}}',
    body: 'Chào {{name}},\n\nCảm ơn bạn đã đăng ký giữ chỗ khoá học {{item}} tại Erasight Academy. Chúng tôi đã ghi nhận thông tin của bạn.\n\nGiáo vụ sẽ liên hệ trong vòng 2 giờ làm việc để tư vấn lộ trình, lịch khai giảng, học phí và hướng dẫn hoàn tất ghi danh.\n\nTìm hiểu thêm về các khoá học tại: https://academy.erasight.net/Homepage',
  },
  material: {
    enabled: true,
    subject: 'Cảm ơn bạn đã tải tài liệu: {{item}}',
    body: 'Chào {{name}},\n\nCảm ơn bạn đã tải tài liệu {{item}} từ thư viện của Erasight Academy.\n\nNếu bạn quan tâm, hãy tìm hiểu thêm về các khoá học của Erasight Academy tại https://academy.erasight.net/Homepage.',
  },
  event_registration: {
    enabled: true,
    subject: 'Xác nhận đăng ký: {{event_title}}',
    body: 'Xin chào {{name}},\n\nCảm ơn bạn đã đăng ký tham dự sự kiện. Đây là email xác nhận đăng ký của bạn.\n\n{{event_title}}\nThời gian: {{event_date}} lúc {{event_time}}\nHình thức: {{event_mode}}\nĐịa điểm: {{event_location}}\n\nLink tham gia: {{join_link}}',
  },
};

module.exports = function init({ DATA_DIR, send, readJson, isAdmin, now = () => Date.now(), deliverFn = mailSmtp.deliver }) {
  const SETTINGS_FILE = path.join(DATA_DIR, 'outbound-settings.json');
  const LOG_FILE = path.join(DATA_DIR, 'outbound-log.jsonl');
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // ---- Secret storage ----------------------------------------------------------------------------
  const KEY = crypto.createHash('sha256').update(String(process.env.MAIL_SECRET_KEY || process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || 'erasight-outbound')).digest();
  function encrypt(text) {
    if (!text) return '';
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
    const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
  }
  function decrypt(text) {
    if (!text) return '';
    try {
      const [iv, tag, data] = String(text).split('.').map((s) => Buffer.from(s, 'base64'));
      const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(data), d.final()]).toString('utf8');
    } catch { return ''; }
  }

  // ---- Settings ----------------------------------------------------------------------------------
  let settings = { provider: 'custom', from: '', fromName: 'Erasight Academy', user: '', host: '', port: 587, secure: false, passEnc: '', ccList: [], templates: {} };
  function loadSettings() {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { /* first run */ }
    settings = { ...settings, ...saved };
    settings.templates = {};
    for (const k of TEMPLATE_KEYS) settings.templates[k] = { ...DEFAULT_TEMPLATES[k], ...((saved.templates || {})[k] || {}) };
  }
  function saveSettings() {
    const tmp = SETTINGS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, SETTINGS_FILE);
  }
  loadSettings();

  // Transport config for mail-smtp.js, or a reason it cannot send yet.
  function transport() {
    const p = settings.provider;
    const pass = decrypt(settings.passEnc);
    const preset = mailSmtp.PROVIDERS[p];
    let relay = null;
    if (preset) relay = { ...preset, user: settings.user, pass };
    else if (p === 'custom' && settings.host) relay = { host: settings.host, port: Number(settings.port) || 587, secure: !!settings.secure, user: settings.user, pass };
    const from = String(settings.from || '').trim().toLowerCase();
    const domain = from.includes('@') ? from.slice(from.indexOf('@') + 1) : '';
    let problem = '';
    if (!relay) problem = 'Chưa chọn nhà cung cấp gửi mail';
    else if (!from || !EMAIL_RE.test(from)) problem = 'Chưa nhập địa chỉ người gửi';
    else if (preset && (!settings.user || !pass)) problem = 'Thiếu tài khoản hoặc mật khẩu ứng dụng';
    else if (preset && from !== String(settings.user).toLowerCase()) problem = 'Người gửi phải trùng tài khoản đăng nhập (Gmail/Outlook)';
    return { ready: !problem, problem, cfg: { helo: domain || 'localhost', from, relay }, from, domain };
  }

  function publicSettings() {
    return {
      provider: settings.provider, from: settings.from, fromName: settings.fromName, user: settings.user,
      host: settings.host, port: settings.port, secure: !!settings.secure, hasPassword: !!settings.passEnc,
      ccList: settings.ccList, templates: settings.templates,
      // only the verdict: transport() also carries the decrypted SMTP password, which must never reach the browser
      status: (({ ready, problem }) => ({ ready, problem }))(transport()),
    };
  }

  // ---- Rendering ---------------------------------------------------------------------------------
  const fill = (text, vars, escape) => String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => {
    const v = vars[k.toLowerCase()];
    return v == null ? '' : (escape ? escapeHtml(v) : String(v).replace(/[\r\n]+/g, ' '));
  });
  const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  function textToHtml(text) {
    const paras = String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const inner = paras.map((p) => {
      const esc = escapeHtml(p).replace(/\n/g, '<br>');
      const linked = esc.replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" style="color:#0C6E70">${u}</a>`);
      return `<p style="margin:0 0 14px;line-height:1.6">${linked}</p>`;
    }).join('');
    return emailHtml.sanitize(`<div style="font-family:Arial,Helvetica,sans-serif;color:#0C2A3A;font-size:15px">${inner}`
      + `<p style="margin:18px 0 0;font-size:13px;color:#6b8590">Erasight Academy · academy.erasight.net</p></div>`);
  }

  // ---- Outbox ------------------------------------------------------------------------------------
  const records = new Map(); // id -> { id, tpl, to, subject, body, vars, meta, status, attempts, nextAt, at, error }
  function appendLog(row) { fs.appendFile(LOG_FILE, JSON.stringify(row) + '\n', () => {}); }
  function loadLog() {
    let raw = '';
    try { raw = fs.readFileSync(LOG_FILE, 'utf8'); } catch { return; }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row.k === 'queued') records.set(row.id, { ...row.rec, status: 'pending', attempts: 0, nextAt: 0 });
      else if (records.has(row.id)) {
        const r = records.get(row.id);
        if (row.k === 'attempt') { r.attempts = row.attempts; r.error = row.error || ''; }
        if (row.k === 'sent') { r.status = 'sent'; r.sentAt = row.at; r.host = row.host || ''; }
        if (row.k === 'failed') { r.status = 'failed'; r.error = row.error || ''; }
      }
    }
    // A send that was started but never recorded as finished is not retried automatically (it may have been delivered).
    for (const r of records.values()) if (r.status === 'pending' && r.attempts > 0) { r.status = 'unknown'; }
  }
  loadLog();

  // Queue one message. Returns the record, or null when the template is switched off.
  function queue({ template, to, vars = {}, meta = {} }) {
    if (!TEMPLATE_KEYS.includes(template)) throw new Error('unknown template ' + template);
    const tpl = settings.templates[template];
    const email = String(to || '').trim().toLowerCase();
    if (!tpl.enabled || !EMAIL_RE.test(email)) return null;
    const v = {};
    for (const [k, val] of Object.entries(vars)) v[k.toLowerCase()] = val == null ? '' : String(val);
    v.first_name = (String(v.name || '').trim().split(/\s+/).pop() || '');
    const rec = {
      id: crypto.randomBytes(8).toString('hex'), tpl: template, to: email,
      subject: fill(tpl.subject, v, false).slice(0, 300), text: fill(tpl.body, v, false),
      meta: { ...meta }, queuedAt: new Date(now()).toISOString(),
    };
    records.set(rec.id, { ...rec, status: 'pending', attempts: 0, nextAt: 0 });
    appendLog({ k: 'queued', id: rec.id, rec, at: rec.queuedAt });
    kick();
    return rec;
  }

  // Wait for a send to finish (used by tests; the server never waits on mail).
  let running = null;
  async function work() {
    const t = now();
    const due = [...records.values()].filter((r) => r.status === 'pending' && r.nextAt <= t).slice(0, 20);
    if (!due.length) return 0;
    const tr = transport();
    if (!tr.ready) return 0; // not configured yet: messages wait in the queue
    for (const r of due) {
      const raw = mailSmtp.assemble(mailSmtp.buildMessage({
        from: tr.from, fromName: settings.fromName || 'Erasight Academy', to: r.to,
        cc: settings.ccList.filter((c) => c !== r.to), subject: r.subject, html: textToHtml(r.text),
        messageId: crypto.randomBytes(12).toString('hex'), domain: tr.domain, date: new Date(now()),
      }), null);
      r.attempts += 1;
      try {
        const res = await deliverFn(r.to, raw, tr.cfg, settings.ccList.filter((c) => c !== r.to));
        r.status = 'sent'; r.sentAt = new Date(now()).toISOString(); r.host = res.host || '';
        appendLog({ k: 'sent', id: r.id, at: r.sentAt, host: r.host });
      } catch (e) {
        r.error = String(e.message || e).slice(0, 300);
        if (e.permanent || r.attempts >= MAX_ATTEMPTS) {
          r.status = 'failed';
          appendLog({ k: 'failed', id: r.id, error: r.error, at: new Date(now()).toISOString() });
        } else {
          r.nextAt = now() + RETRY_MIN[Math.min(r.attempts - 1, RETRY_MIN.length - 1)] * 60_000;
          appendLog({ k: 'attempt', id: r.id, attempts: r.attempts, error: r.error });
        }
      }
    }
    return due.length;
  }
  function kick() {
    if (running) return;
    running = work().catch((e) => console.error('outbound mail worker:', e.message)).finally(() => { running = null; });
  }
  const timer = setInterval(kick, 20_000);
  if (timer.unref) timer.unref();

  function view(r) {
    return { id: r.id, template: r.tpl, to: r.to, subject: r.subject, status: r.status, attempts: r.attempts,
      queuedAt: r.queuedAt, sentAt: r.sentAt || null, error: r.error || '', meta: r.meta || {} };
  }

  // ---- Admin API (mounted under /api/admin/outbound) ----------------------------------------------
  const sanitizeCc = (list) => {
    const out = [];
    for (const x of Array.isArray(list) ? list : String(list || '').split(/[\s,;]+/)) {
      const e = String(x || '').trim().toLowerCase();
      if (!e) continue;
      if (!EMAIL_RE.test(e)) throw Object.assign(new Error('Email CC không hợp lệ: ' + e), { status: 400 });
      if (!out.includes(e)) out.push(e);
    }
    if (out.length > 20) throw Object.assign(new Error('Tối đa 20 địa chỉ CC'), { status: 400 });
    return out;
  };

  async function handle(req, res, pathname) {
    if (!isAdmin(req)) return send(res, 401, { error: 'Login required' });
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'erasight-admin') return send(res, 403, { error: 'Bad request' });
    const fail = (e) => send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    try {
      if (pathname === '/api/admin/outbound/settings' && req.method === 'GET') return send(res, 200, { settings: publicSettings() });
      if (pathname === '/api/admin/outbound/settings' && req.method === 'PUT') {
        const b = await readJson(req);
        const provider = String(b.provider || '').trim().toLowerCase();
        if (!['gmail', 'outlook', 'custom'].includes(provider)) return send(res, 400, { error: 'Nhà cung cấp không hợp lệ' });
        const from = String(b.from || '').trim().toLowerCase();
        if (from && !EMAIL_RE.test(from)) return send(res, 400, { error: 'Địa chỉ người gửi không hợp lệ' });
        const next = { ...settings, provider, from, fromName: String(b.fromName || 'Erasight Academy').trim().slice(0, 80),
          user: String(b.user || '').trim().slice(0, 200), ccList: sanitizeCc(b.ccList) };
        if (provider === 'custom') {
          next.host = String(b.host || '').trim().slice(0, 200);
          const port = Number(b.port);
          if (b.host && (!Number.isInteger(port) || port < 1 || port > 65535)) return send(res, 400, { error: 'Cổng SMTP không hợp lệ' });
          next.port = port || 587;
          next.secure = !!b.secure;
        }
        if (typeof b.password === 'string' && b.password !== '') next.passEnc = encrypt(b.password);
        if (b.clearPassword) next.passEnc = '';
        settings = next; saveSettings();
        return send(res, 200, { settings: publicSettings() });
      }
      if (pathname === '/api/admin/outbound/test' && req.method === 'POST') {
        const b = await readJson(req);
        const to = String(b.to || '').trim().toLowerCase();
        if (!EMAIL_RE.test(to)) return send(res, 400, { error: 'Địa chỉ nhận thử không hợp lệ' });
        const tr = transport();
        if (!tr.ready) return send(res, 400, { error: tr.problem });
        const raw = mailSmtp.assemble(mailSmtp.buildMessage({ from: tr.from, fromName: settings.fromName, to, cc: [],
          subject: '[GỬI THỬ] Erasight Academy', html: textToHtml('Đây là email thử từ mục Email chung của Erasight Academy.'),
          messageId: crypto.randomBytes(12).toString('hex'), domain: tr.domain, date: new Date(now()) }), null);
        try {
          const r = await deliverFn(to, raw, tr.cfg, []);
          return send(res, 200, { ok: true, host: r.host || '' });
        } catch (e) {
          return send(res, 502, { ok: false, error: String(e.message || e).slice(0, 300) });
        }
      }
      if (pathname === '/api/admin/outbound/templates' && req.method === 'GET') {
        return send(res, 200, { templates: TEMPLATE_KEYS.map((k) => ({ key: k, name: TEMPLATE_NAMES[k], ...settings.templates[k] })) });
      }
      const m = pathname.match(/^\/api\/admin\/outbound\/templates\/(lead|material|event_registration)$/);
      if (m && req.method === 'PUT') {
        const b = await readJson(req);
        const subject = String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
        const body = String(b.body || '').slice(0, 5000);
        if (!subject) return send(res, 400, { error: 'Tiêu đề không được trống' });
        settings.templates[m[1]] = { ...settings.templates[m[1]], enabled: !!b.enabled, subject, body };
        saveSettings();
        return send(res, 200, { template: { key: m[1], name: TEMPLATE_NAMES[m[1]], ...settings.templates[m[1]] } });
      }
      if (pathname === '/api/admin/outbound/log' && req.method === 'GET') {
        const url = new URL(req.url, 'http://x');
        const tpl = url.searchParams.get('template') || '';
        const status = url.searchParams.get('status') || '';
        const docId = url.searchParams.get('docId') || '';
        const limit = Math.min(500, Number(url.searchParams.get('limit')) || 100);
        const rows = [...records.values()]
          .filter((r) => (!tpl || r.tpl === tpl) && (!status || r.status === status) && (!docId || (r.meta && r.meta.docId === docId)))
          .sort((a, b) => String(b.queuedAt).localeCompare(String(a.queuedAt)))
          .slice(0, limit).map(view);
        return send(res, 200, { entries: rows, total: records.size });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) { return fail(e); }
  }

  // Per-material counts (used by the Tài liệu tab). Only "material" messages carry a docId.
  function materialStats() {
    const out = {};
    for (const r of records.values()) {
      if (r.tpl !== 'material' || !r.meta || !r.meta.docId) continue;
      const s = out[r.meta.docId] || (out[r.meta.docId] = { sent: 0, failed: 0, pending: 0, unknown: 0, lastAt: '' });
      if (r.status === 'sent') s.sent += 1; else if (r.status === 'failed') s.failed += 1;
      else if (r.status === 'unknown') s.unknown += 1; else s.pending += 1;
      const at = r.sentAt || r.queuedAt || '';
      if (at > s.lastAt) s.lastAt = at;
    }
    return out;
  }

  // Whether a template is switched on in the admin (callers skip the old per-event email when it is).
  const enabled = (template) => !!(settings.templates[template] && settings.templates[template].enabled);

  return { queue, handle, enabled, materialStats, publicSettings, _work: work, _records: records, _settings: () => settings };
};
