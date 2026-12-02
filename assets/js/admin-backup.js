/**
 * ERASIGHT ADMIN — "Sao lưu & Khôi phục" tab.
 * Export Full Backup (.ZIP with storage/* files) / Quick Snapshot (.JSON),
 * Safe Preview Restore with pre-restore rollback point, and Server History Log.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const HDR = { 'X-Requested-With': 'erasight-admin' };
  const JSON_HDR = Object.assign({ 'Content-Type': 'application/json' }, HDR);

  let jsZipPromise = null;
  let backupSnapshot = null;
  let parsedRestorePkg = null;
  let backupHistory = [];

  function ensureJsZip() {
    if (window.JSZip) return Promise.resolve(window.JSZip);
    if (jsZipPromise) return jsZipPromise;
    jsZipPromise = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
      sc.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('Không thể khởi tạo thư viện JSZip')));
      sc.onerror = () => { jsZipPromise = null; reject(new Error('Không tải được thư viện nén ZIP (cdnjs)')); };
      document.head.appendChild(sc);
    });
    return jsZipPromise;
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + ' MB';
    return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d);
  }

  function fmtDur(ms) {
    const n = Number(ms) || 0;
    return n < 1000 ? `${n}ms` : `${(n / 1000).toFixed(1)}s`;
  }

  function setProgress(wrapId, txtId, pctId, barId, pct, msg, show = true) {
    const wrap = $(wrapId);
    const txt = $(txtId);
    const pctEl = $(pctId);
    const bar = $(barId);
    if (wrap) wrap.hidden = !show;
    if (txt && msg !== undefined) txt.textContent = msg;
    const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
    if (pctEl) pctEl.textContent = clamped + '%';
    if (bar) bar.style.width = clamped + '%';
  }

  function triggerBlobDownload(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  function updateLastBackupUI() {
    const el = $('bkLastTime');
    if ($('sideBackupCount')) $('sideBackupCount').textContent = backupHistory.length;
    if (!el) return;
    const latest = (backupHistory || []).find((x) => x.type === 'zip' || x.type === 'json');
    if (!latest) {
      el.textContent = 'Chưa backup gần đây';
      el.className = 'bk-tag';
      return;
    }
    const t = fmtTime(latest.finishedAt || latest.startedAt);
    if (latest.status === 'success') {
      el.textContent = '✓ THÀNH CÔNG · ' + t;
      el.className = 'bk-tag ok';
    } else if (latest.status === 'partial') {
      el.textContent = `⚠ CẢNH BÁO (${(latest.errors || []).length} lỗi) · ${t}`;
      el.className = 'bk-tag warn';
    } else if (latest.status === 'failed') {
      el.textContent = '✕ THẤT BẠI · ' + t;
      el.className = 'bk-tag bad';
    } else {
      el.textContent = '⏳ ĐANG CHẠY · ' + t;
      el.className = 'bk-tag run';
    }
  }

  async function saveBackupLog(entry, opts = {}) {
    try {
      const r = await fetch('/api/admin/backup', {
        method: 'POST',
        headers: JSON_HDR,
        body: JSON.stringify({
          action: 'log',
          entry,
          saveServerSnapshot: !!opts.saveServerSnapshot,
          savePreRestoreSnapshot: !!opts.savePreRestoreSnapshot,
          snapshotData: opts.snapshotData || null,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && Array.isArray(d.history)) {
        backupHistory = d.history;
        updateLastBackupUI();
        renderBackupHistory();
      }
      return d.entry || entry;
    } catch {
      return entry;
    }
  }

  async function uploadBackupArchive(runId, blobOrFile, ext = 'zip') {
    if (!blobOrFile || blobOrFile.size > 145 * 1024 * 1024) return '';
    try {
      const r = await fetch(`/api/admin/backup/archive/${encodeURIComponent(runId)}?ext=${encodeURIComponent(ext)}`, {
        method: 'PUT',
        headers: Object.assign({ 'Content-Type': ext === 'json' ? 'application/json' : 'application/zip' }, HDR),
        body: blobOrFile,
      });
      const d = await r.json().catch(() => ({}));
      return r.ok ? (d.url || '') : '';
    } catch {
      return '';
    }
  }

  function renderBackupHistory() {
    const body = $('bkHistoryBody');
    if (!body) return;
    const f = $('bkHistFilter')?.value || 'all';
    const list = (backupHistory || []).filter((it) => {
      if (f === 'all') return true;
      if (f === 'restore') return it.type === 'restore';
      return it.status === f;
    });
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="5" style="color:var(--crm-slate);text-align:center;padding:24px;">Chưa có bản ghi sao lưu nào phù hợp bộ lọc.</td></tr>';
      return;
    }
    body.innerHTML = list.map((it) => {
      const typeLabel = it.type === 'zip' ? 'FULL ZIP' : (it.type === 'json' ? 'JSON' : 'RESTORE');
      const typeCls = it.type === 'zip' ? 'zip' : (it.type === 'json' ? 'json' : 'restore');
      let stBadge = '<span class="bk-tag run">⏳ ĐANG CHẠY</span>';
      if (it.status === 'success') stBadge = '<span class="bk-tag ok">✓ THÀNH CÔNG</span>';
      else if (it.status === 'partial') stBadge = `<span class="bk-tag warn">⚠ THIẾU (${(it.errors || []).length} lỗi)</span>`;
      else if (it.status === 'failed') stBadge = '<span class="bk-tag bad">✕ THẤT BẠI</span>';

      const c = it.counts || {};
      const parts = [];
      if (it.sizeBytes) parts.push(fmtBytes(it.sizeBytes));
      if (c.documents !== undefined) parts.push(`${c.documents} tài liệu`);
      if (c.showcases !== undefined) parts.push(`${c.showcases} sản phẩm`);
      if (c.events !== undefined) parts.push(`${c.events} sự kiện`);
      if (c.shortLinks !== undefined) parts.push(`${c.shortLinks} short link`);
      if (c.filesTotal !== undefined) parts.push(`${c.filesOk ?? c.filesTotal}/${c.filesTotal} file`);

      const errs = Array.isArray(it.errors) ? it.errors : [];
      const errHtml = errs.length
        ? `<details class="bk-err-box" ${it.status === 'failed' || it.status === 'partial' ? 'open' : ''}><summary>Chi tiết lỗi (${errs.length})</summary><ul>${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></details>`
        : '';

      const canRetry = (it.status === 'failed' || it.status === 'partial') && (it.type === 'zip' || it.type === 'json');
      const dlUrl = it.archiveUrl || it.snapshotUrl || '';
      const snapLoad = dlUrl ? `<button type="button" class="crm-btn sm teal" data-bk-load-snap="${esc(it.id)}" title="Nạp bản backup này vào mục Khôi phục">↻ Khôi phục</button>` : '';
      const snapDl = dlUrl ? `<a class="crm-btn sm" href="${esc(dlUrl + (dlUrl.includes('?') ? '&' : '?') + 'download=1')}" title="Tải xuống bản sao lưu từ máy chủ">⬇ ${it.archiveUrl ? 'ZIP' : 'JSON'}</a>` : '';
      const rollbackBtn = it.rollbackUrl ? `<button type="button" class="crm-btn sm" data-bk-rollback="${esc(it.id)}" title="Quay lại trạng thái ngay trước lần khôi phục này">↩ Rollback</button>` : '';
      const retryBtn = canRetry ? `<button type="button" class="crm-btn sm accent" data-bk-retry="${esc(it.type)}">↻ Chạy lại</button>` : '';

      return `<tr>
        <td style="white-space:nowrap;"><strong>${esc(fmtTime(it.startedAt))}</strong>${it.durationMs ? `<br><small style="color:var(--crm-slate);">${esc(fmtDur(it.durationMs))}</small>` : ''}</td>
        <td><span class="bk-tag ${typeCls}">${typeLabel}</span></td>
        <td style="white-space:nowrap;">${stBadge}</td>
        <td>
          <div class="bk-rec-title">${esc(it.fileName || it.note || 'Backup run')}</div>
          ${parts.length ? `<div class="bk-rec-meta">${esc(parts.join(' · '))}</div>` : ''}
          ${it.note && it.fileName ? `<div class="bk-rec-meta">${esc(it.note)}</div>` : ''}
          ${errHtml}
        </td>
        <td style="white-space:nowrap;"><div class="bk-row-acts">${retryBtn}${snapLoad}${snapDl}${rollbackBtn}<button type="button" class="crm-btn sm danger" data-bk-del="${esc(it.id)}" title="Xóa bản ghi lịch sử">×</button></div></td>
      </tr>`;
    }).join('');
  }

  async function fetchFullBackupPayload() {
    const r = await fetch('/api/admin/backup?t=' + Date.now(), { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    backupSnapshot = d;
    if (Array.isArray(d.history)) backupHistory = d.history;
    const c = d.meta?.counts || {};
    if ($('bkKpiContent')) $('bkKpiContent').textContent = (c.documents || 0) + (c.showcases || 0);
    if ($('bkKpiEvents')) $('bkKpiEvents').textContent = `${c.events || 0} / ${c.shortLinks || 0}`;
    if ($('bkKpiFiles')) $('bkKpiFiles').textContent = c.files || 0;
    if ($('bkKpiSize')) $('bkKpiSize').textContent = fmtBytes(c.totalBytes || 0);
    updateLastBackupUI();
    renderBackupHistory();
    return d;
  }

  async function load() {
    updateLastBackupUI();
    renderBackupHistory();
    try {
      await fetchFullBackupPayload();
    } catch (err) {
      const hint = $('bkRestoreHint');
      if (hint && !parsedRestorePkg) hint.textContent = 'Không tải được thống kê backup: ' + err.message;
    }
  }

  function populateRestorePreview(pkg, labelHtml, hintText) {
    parsedRestorePkg = pkg;
    const d = pkg.data.data || {};
    const l = pkg.data.logs || {};
    const filesCount = pkg.storageEntries.length;

    if ($('bkRestoreSummary')) $('bkRestoreSummary').innerHTML = labelHtml;
    const hasDocs = Array.isArray(d.documents);
    const hasShc = Array.isArray(d.showcases);
    const hasEv = Array.isArray(d.events);
    const hasLinks = !!(d.shortLinks && Array.isArray(d.shortLinks.links));
    const hasLogs = !!(l && Object.values(l).some((v) => typeof v === 'string' && v.length > 0));

    if ($('bkChkDocs')) { $('bkChkDocs').disabled = !hasDocs; $('bkChkDocs').checked = hasDocs; }
    if ($('bkChkShowcases')) { $('bkChkShowcases').disabled = !hasShc; $('bkChkShowcases').checked = hasShc; }
    if ($('bkChkEvents')) { $('bkChkEvents').disabled = !hasEv; $('bkChkEvents').checked = hasEv; }
    if ($('bkChkShortLinks')) { $('bkChkShortLinks').disabled = !hasLinks; $('bkChkShortLinks').checked = hasLinks; }
    if ($('bkChkLogs')) { $('bkChkLogs').disabled = !hasLogs; $('bkChkLogs').checked = hasLogs; }
    if ($('bkChkFiles')) { $('bkChkFiles').disabled = !filesCount; $('bkChkFiles').checked = filesCount > 0; }

    const hint = $('bkRestoreHint');
    if (hint) {
      hint.textContent = hintText;
      hint.classList.add('done');
    }
    if ($('bkRestoreInfo')) $('bkRestoreInfo').hidden = false;
    setProgress('bkResProgWrap', 'bkResProgTxt', 'bkResProgPct', 'bkResProgBar', 0, '', false);
  }

  async function parseBackupBlob(blobOrFile, fileName) {
    let data = null;
    const storageEntries = [];
    if (/\.json$/i.test(fileName)) {
      data = JSON.parse(await blobOrFile.text());
    } else {
      const JSZip = await ensureJsZip();
      const zip = await JSZip.loadAsync(blobOrFile);
      const bFile = zip.file('backup.json');
      if (!bFile) throw new Error('File ZIP không chứa backup.json hợp lệ');
      data = JSON.parse(await bFile.async('string'));
      zip.forEach((relPath, entry) => {
        if (!entry.dir && relPath.startsWith('storage/') && relPath.length > 8) {
          storageEntries.push({ pathname: relPath.slice(8), entry });
        }
      });
    }
    if (!data || typeof data !== 'object' || !data.data) {
      throw new Error('Cấu trúc file backup không hợp lệ (thiếu trường data)');
    }
    return { data, storageEntries, fileName, rawFile: blobOrFile instanceof File ? blobOrFile : null };
  }

  function initEvents() {
    $('bkRefreshBtn')?.addEventListener('click', () => load());
    $('bkHistRefreshBtn')?.addEventListener('click', () => load());
    $('bkHistFilter')?.addEventListener('change', renderBackupHistory);

    // Quick JSON export
    $('bkExportJsonBtn')?.addEventListener('click', async () => {
      const btn = $('bkExportJsonBtn');
      const zbtn = $('bkExportZipBtn');
      btn.disabled = true;
      if (zbtn) zbtn.disabled = true;
      const runId = 'bk-json-' + Date.now().toString(36);
      const t0 = Date.now();
      const startedAt = new Date(t0).toISOString();
      await saveBackupLog({ id: runId, type: 'json', status: 'running', startedAt, note: 'Đang xuất JSON snapshot…' });
      try {
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 40, 'Đang thu thập toàn bộ JSON metadata & logs…', true);
        const data = await fetchFullBackupPayload();
        const { history: _h, ...cleanData } = data;
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
        const fileName = `erasight-data-snapshot-${stamp}.json`;
        const jsonBlob = new Blob([JSON.stringify(cleanData, null, 2)], { type: 'application/json;charset=utf-8' });
        triggerBlobDownload(jsonBlob, fileName);

        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 85, 'Đang lưu bản sao JSON trên máy chủ…', true);
        const mc = data.meta?.counts || {};
        await saveBackupLog({
          id: runId,
          type: 'json',
          status: 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          fileName,
          sizeBytes: jsonBlob.size,
          counts: {
            documents: mc.documents || 0,
            showcases: mc.showcases || 0,
            events: mc.events || 0,
            shortLinks: mc.shortLinks || 0,
            filesOk: 0,
            filesTotal: mc.files || 0,
          },
          errors: [],
          note: 'Đã tải JSON snapshot và lưu bản sao trên máy chủ.',
        }, { saveServerSnapshot: true, snapshotData: cleanData });
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 100, 'Hoàn tất tải JSON snapshot!', true);
      } catch (err) {
        await saveBackupLog({
          id: runId,
          type: 'json',
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          errors: [err.message || 'Unknown JSON backup error'],
          note: 'Backup JSON thất bại — bấm Chạy lại để thử lại.',
        });
        alert('Backup JSON thất bại: ' + err.message);
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 0, '', false);
      } finally {
        btn.disabled = false;
        if (zbtn) zbtn.disabled = false;
      }
    });

    // Full ZIP export
    $('bkExportZipBtn')?.addEventListener('click', async () => {
      const btn = $('bkExportZipBtn');
      const jbtn = $('bkExportJsonBtn');
      btn.disabled = true;
      if (jbtn) jbtn.disabled = true;
      const runId = 'bk-zip-' + Date.now().toString(36);
      const t0 = Date.now();
      const startedAt = new Date(t0).toISOString();
      await saveBackupLog({ id: runId, type: 'zip', status: 'running', startedAt, note: 'Đang đóng gói Full Backup (.ZIP)…' });

      try {
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 5, 'Đang nạp thư viện nén ZIP & danh sách dữ liệu…', true);
        const [JSZip, data] = await Promise.all([ensureJsZip(), fetchFullBackupPayload()]);
        const { history: _h, ...cleanData } = data;
        const zip = new JSZip();
        const files = cleanData.files || [];
        zip.file('backup.json', JSON.stringify(cleanData, null, 2));

        const mc = data.meta?.counts || {};
        const reportLines = [
          'ERASIGHT ACADEMY — FULL ADMIN DATA BACKUP',
          'Exported At: ' + data.meta.exportedAt,
          'Note: Blog posts live in headless WordPress and are not included.',
          'Documents: ' + (mc.documents || 0),
          'Student Showcases: ' + (mc.showcases || 0),
          'Events: ' + (mc.events || 0),
          'Short Links: ' + (mc.shortLinks || 0),
          'Event Registrations (log lines): ' + (mc.registrations || 0),
          'Survey Responses (log lines): ' + (mc.surveyResponses || 0),
          'Storage Files: ' + files.length + ' (' + fmtBytes(mc.totalBytes || 0) + ')',
          '',
          'RESTORE GUIDE:',
          '1. Vao /admin -> tab Sao luu & Khoi phuc',
          '2. Chon file .zip nay de xem truoc va khoi phuc toan bo du lieu + file tai nguyen.',
        ];
        zip.file('README.txt', reportLines.join('\r\n'));

        const failed = [];
        const total = files.length;
        let done = 0;
        let cursor = 0;
        const worker = async () => {
          while (cursor < total) {
            const idx = cursor++;
            const f = files[idx];
            try {
              const resp = await fetch(f.url, { cache: 'no-store' });
              if (!resp.ok) throw new Error('HTTP ' + resp.status);
              const buf = await resp.arrayBuffer();
              zip.file('storage/' + f.pathname, buf);
            } catch (err) {
              failed.push(`${f.pathname}: ${err.message}`);
            } finally {
              done++;
              const pct = 10 + Math.round((done / Math.max(1, total)) * 65);
              setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', pct, `Đang tải file tài nguyên (${done}/${total}): ${f.name}`, true);
            }
          }
        };
        if (total > 0) {
          await Promise.all(Array.from({ length: Math.min(3, total) }, worker));
        }
        if (failed.length) {
          reportLines.push('', 'FAILED FILES (' + failed.length + '):', ...failed);
          zip.file('backup-report.txt', reportLines.join('\r\n'));
        }

        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 80, 'Đang nén file .ZIP (vui lòng giữ nguyên tab)…', true);
        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 5 } }, (meta) => {
          const pct = 80 + Math.round((meta.percent || 0) * 0.14);
          setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', pct, `Đang đóng gói ZIP (${Math.round(meta.percent || 0)}%)…`, true);
        });

        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
        const fileName = `erasight-full-backup-${stamp}.zip`;
        triggerBlobDownload(zipBlob, fileName);

        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 95, 'Đang lưu bản lưu trữ lên máy chủ…', true);
        const archiveUrl = await uploadBackupArchive(runId, zipBlob, 'zip');
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 98, 'Đang ghi lịch sử sao lưu…', true);

        await saveBackupLog({
          id: runId,
          type: 'zip',
          status: failed.length ? 'partial' : 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          fileName,
          sizeBytes: zipBlob.size,
          archiveUrl,
          counts: {
            documents: mc.documents || 0,
            showcases: mc.showcases || 0,
            events: mc.events || 0,
            shortLinks: mc.shortLinks || 0,
            filesOk: total - failed.length,
            filesFailed: failed.length,
            filesTotal: total,
          },
          errors: failed,
          note: failed.length
            ? `Thiếu ${failed.length}/${total} file tài nguyên — xem chi tiết lỗi và bấm Chạy lại.`
            : 'Đã đóng gói đầy đủ dữ liệu + file tài nguyên và lưu bản sao trên máy chủ.',
        }, { saveServerSnapshot: true, snapshotData: cleanData });

        setProgress(
          'bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 100,
          failed.length ? `Đã tải xong ZIP (${failed.length} file lỗi — xem bảng lịch sử)` : 'Hoàn tất Full Backup (.ZIP)!',
          true
        );
      } catch (err) {
        await saveBackupLog({
          id: runId,
          type: 'zip',
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          errors: [err.message || 'Unknown ZIP backup error'],
          note: 'Full Backup (.ZIP) thất bại — bấm Chạy lại để chạy lại.',
        });
        alert('Full Backup (.ZIP) thất bại: ' + err.message);
        setProgress('bkProgWrap', 'bkProgTxt', 'bkProgPct', 'bkProgBar', 0, '', false);
      } finally {
        btn.disabled = false;
        if (jbtn) jbtn.disabled = false;
      }
    });

    // Pick local backup file
    $('bkPickFileBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      $('bkRestoreFile')?.click();
    });

    async function handleLocalRestoreFile(f) {
      const infoBox = $('bkRestoreInfo');
      const hint = $('bkRestoreHint');
      parsedRestorePkg = null;
      if (!f) {
        if (infoBox) infoBox.hidden = true;
        return;
      }
      if (hint) {
        hint.textContent = 'Đang đọc file: ' + f.name + '…';
        hint.classList.remove('done');
      }
      try {
        const pkg = await parseBackupBlob(f, f.name);
        const d = pkg.data.data || {};
        const exportedAt = pkg.data.meta?.exportedAt ? fmtTime(pkg.data.meta.exportedAt) : 'Không rõ thời gian';
        const html = `📦 Bản backup: <code>${esc(f.name)}</code> · Thời điểm: <b>${esc(exportedAt)}</b><br><small style="color:var(--crm-slate);">Tài liệu: ${(d.documents || []).length} · Sản phẩm HV: ${(d.showcases || []).length} · Sự kiện: ${(d.events || []).length} · Short links: ${(d.shortLinks?.links || []).length} · File tài nguyên trong gói: ${pkg.storageEntries.length}</small>`;
        populateRestorePreview(pkg, html, '✓ Đã đọc thành công: ' + f.name);
      } catch (err) {
        parsedRestorePkg = null;
        if (infoBox) infoBox.hidden = true;
        if (hint) {
          hint.textContent = 'Lỗi đọc file backup: ' + err.message;
          hint.classList.remove('done');
        }
        alert('Không đọc được file backup: ' + err.message);
      }
    }

    $('bkRestoreFile')?.addEventListener('change', () => {
      handleLocalRestoreFile($('bkRestoreFile')?.files[0]);
    });

    const dz = $('bkDropzone');
    if (dz) {
      ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('is-drag'); }));
      ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('is-drag'); }));
      dz.addEventListener('drop', (e) => {
        const f = e.dataTransfer?.files?.[0];
        if (f) handleLocalRestoreFile(f);
      });
    }

    // Execute Restore
    $('bkRestoreBtn')?.addEventListener('click', async () => {
      if (!parsedRestorePkg) { alert('Hãy chọn file backup trước!'); return; }
      const doDocs = !!$('bkChkDocs')?.checked && Array.isArray(parsedRestorePkg.data.data?.documents);
      const doShowcases = !!$('bkChkShowcases')?.checked && Array.isArray(parsedRestorePkg.data.data?.showcases);
      const doEvents = !!$('bkChkEvents')?.checked && Array.isArray(parsedRestorePkg.data.data?.events);
      const doShortLinks = !!$('bkChkShortLinks')?.checked && Array.isArray(parsedRestorePkg.data.data?.shortLinks?.links);
      const doLogs = !!$('bkChkLogs')?.checked;
      const doFiles = !!$('bkChkFiles')?.checked && parsedRestorePkg.storageEntries.length > 0;

      if (!doDocs && !doShowcases && !doEvents && !doShortLinks && !doLogs && !doFiles) {
        alert('Hãy chọn ít nhất 1 mục để khôi phục!');
        return;
      }
      if (!confirm('Xác nhận khôi phục dữ liệu đã chọn từ bản backup này?\nHệ thống sẽ tự động tạo 1 bản Rollback trước khi ghi đè.')) return;

      const btn = $('bkRestoreBtn');
      btn.disabled = true;
      const runId = 'bk-res-' + Date.now().toString(36);
      const t0 = Date.now();
      const startedAt = new Date(t0).toISOString();
      const restoreErrs = [];

      await saveBackupLog(
        { id: runId, type: 'restore', status: 'running', startedAt, fileName: parsedRestorePkg.fileName || '', note: 'Đang tạo điểm Rollback & khôi phục dữ liệu…' },
        { savePreRestoreSnapshot: true }
      );

      try {
        let fileErr = 0;
        const totalFiles = doFiles ? parsedRestorePkg.storageEntries.length : 0;
        if (doFiles) {
          const entries = parsedRestorePkg.storageEntries;
          let done = 0;
          for (const item of entries) {
            try {
              const blob = await item.entry.async('blob');
              const put = await fetch(`/api/admin/backup/file?path=${encodeURIComponent(item.pathname)}`, {
                method: 'PUT',
                headers: Object.assign({ 'Content-Type': blob.type || 'application/octet-stream' }, HDR),
                body: blob,
              });
              const pd = await put.json().catch(() => ({}));
              if (!put.ok) throw new Error(pd.error || ('PUT ' + put.status));
            } catch (fe) {
              fileErr++;
              restoreErrs.push(`${item.pathname}: ${fe.message || 'Upload failed'}`);
            } finally {
              done++;
              const pct = Math.round((done / entries.length) * 75);
              setProgress('bkResProgWrap', 'bkResProgTxt', 'bkResProgPct', 'bkResProgBar', pct, `Đang khôi phục file (${done}/${entries.length}): ${item.pathname}`, true);
            }
          }
        }

        if (doDocs || doShowcases || doEvents || doShortLinks || doLogs) {
          setProgress('bkResProgWrap', 'bkResProgTxt', 'bkResProgPct', 'bkResProgBar', 85, 'Đang ghi dữ liệu & nạp lại bộ nhớ hệ thống…', true);
          const r = await fetch('/api/admin/backup', {
            method: 'POST',
            headers: JSON_HDR,
            body: JSON.stringify({
              action: 'restore',
              restoreDocs: doDocs,
              restoreShowcases: doShowcases,
              restoreEvents: doEvents,
              restoreShortLinks: doShortLinks,
              restoreLogs: doLogs,
              data: parsedRestorePkg.data.data,
              logs: parsedRestorePkg.data.logs || {},
            }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || 'Restore DB failed');
        }

        let archiveUrl = '';
        if (parsedRestorePkg.rawFile && /\.zip$/i.test(parsedRestorePkg.fileName || '')) {
          setProgress('bkResProgWrap', 'bkResProgTxt', 'bkResProgPct', 'bkResProgBar', 94, 'Đang lưu bản ZIP vào lịch sử…', true);
          archiveUrl = await uploadBackupArchive(runId, parsedRestorePkg.rawFile, 'zip');
        }

        const rd = parsedRestorePkg.data.data || {};
        const restoredLabels = [
          doDocs && 'Tài liệu',
          doShowcases && 'Sản phẩm HV',
          doEvents && 'Sự kiện',
          doShortLinks && 'Short links',
          doLogs && 'Logs',
          doFiles && `${totalFiles} files`,
        ].filter(Boolean);

        await saveBackupLog({
          id: runId,
          type: 'restore',
          status: fileErr ? 'partial' : 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          fileName: parsedRestorePkg.fileName || '',
          sizeBytes: parsedRestorePkg.rawFile?.size || 0,
          archiveUrl,
          counts: {
            documents: (rd.documents || []).length,
            showcases: (rd.showcases || []).length,
            events: (rd.events || []).length,
            shortLinks: (rd.shortLinks?.links || []).length,
            filesOk: totalFiles - fileErr,
            filesFailed: fileErr,
            filesTotal: totalFiles,
          },
          errors: restoreErrs,
          note: fileErr
            ? `Khôi phục xong nhưng ${fileErr}/${totalFiles} file bị lỗi.`
            : `Khôi phục thành công (${restoredLabels.join(' + ')}) — không gián đoạn server.`,
        }, { saveServerSnapshot: true, snapshotData: parsedRestorePkg.data });

        setProgress(
          'bkResProgWrap', 'bkResProgTxt', 'bkResProgPct', 'bkResProgBar', 100,
          fileErr ? `Khôi phục xong (${fileErr} file lỗi)` : 'Khôi phục toàn bộ dữ liệu thành công!',
          true
        );

        if (typeof window.AdminReloadAll === 'function') window.AdminReloadAll();
        await load();
      } catch (err) {
        await saveBackupLog({
          id: runId,
          type: 'restore',
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          fileName: parsedRestorePkg.fileName || '',
          errors: [err.message || 'Restore failed', ...restoreErrs],
          note: 'Khôi phục thất bại — kiểm tra chi tiết lỗi.',
        });
        alert('Khôi phục thất bại: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    // History row actions
    $('bkHistoryBody')?.addEventListener('click', async (e) => {
      const retry = e.target.closest('[data-bk-retry]');
      if (retry) {
        if (retry.dataset.bkRetry === 'json') $('bkExportJsonBtn')?.click();
        else $('bkExportZipBtn')?.click();
        return;
      }

      const del = e.target.closest('[data-bk-del]');
      if (del) {
        if (!confirm('Xóa dòng lịch sử backup này?')) return;
        const r = await fetch('/api/admin/backup', {
          method: 'POST',
          headers: JSON_HDR,
          body: JSON.stringify({ action: 'delete-log', id: del.dataset.bkDel }),
        });
        const d = await r.json().catch(() => ({}));
        if (r.ok && Array.isArray(d.history)) {
          backupHistory = d.history;
          updateLastBackupUI();
          renderBackupHistory();
        }
        return;
      }

      const loadBtn = e.target.closest('[data-bk-load-snap]');
      if (loadBtn) {
        const item = (backupHistory || []).find((x) => x.id === loadBtn.dataset.bkLoadSnap);
        if (!item || (!item.archiveUrl && !item.snapshotUrl)) return;
        loadBtn.disabled = true;
        try {
          const url = item.archiveUrl || item.snapshotUrl;
          const resp = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const blob = await resp.blob();
          const fName = item.fileName || (item.id + (item.archiveUrl ? '.zip' : '.json'));
          const pkg = await parseBackupBlob(blob, fName);
          const d = pkg.data.data || {};
          const exportedAt = pkg.data.meta?.exportedAt ? fmtTime(pkg.data.meta.exportedAt) : fmtTime(item.startedAt);
          const srcNote = item.archiveUrl
            ? `Archive .ZIP trên máy chủ · File tài nguyên: ${pkg.storageEntries.length}`
            : 'Snapshot .JSON trên máy chủ (metadata & logs)';
          const html = `🗄️ Bản lưu trên máy chủ: <code>${esc(fName)}</code> · Thời điểm: <b>${esc(exportedAt)}</b><br><small style="color:var(--crm-slate);">Tài liệu: ${(d.documents || []).length} · Sản phẩm HV: ${(d.showcases || []).length} · Sự kiện: ${(d.events || []).length} · Short links: ${(d.shortLinks?.links || []).length} · (${srcNote})</small>`;
          populateRestorePreview(pkg, html, '✓ Đã nạp bản lưu máy chủ: ' + fName);
          $('bkRestoreInfo')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch (err) {
          alert('Không tải được bản lưu backup: ' + err.message);
        } finally {
          loadBtn.disabled = false;
        }
        return;
      }

      const rbBtn = e.target.closest('[data-bk-rollback]');
      if (rbBtn) {
        const item = (backupHistory || []).find((x) => x.id === rbBtn.dataset.bkRollback);
        if (!item || !item.rollbackUrl) return;
        rbBtn.disabled = true;
        try {
          const resp = await fetch(item.rollbackUrl + (item.rollbackUrl.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          const fName = 'pre-restore-' + item.id + '.json';
          const pkg = { data, storageEntries: [], fileName: fName, rawFile: null };
          const d = data.data || {};
          const exportedAt = data.meta?.exportedAt ? fmtTime(data.meta.exportedAt) : fmtTime(item.startedAt);
          const html = `↩ Bản Rollback trước lần khôi phục: <code>${esc(fName)}</code> · Thời điểm: <b>${esc(exportedAt)}</b><br><small style="color:var(--crm-slate);">Tài liệu: ${(d.documents || []).length} · Sản phẩm HV: ${(d.showcases || []).length} · Sự kiện: ${(d.events || []).length} · Short links: ${(d.shortLinks?.links || []).length} · (Trạng thái dữ liệu ngay trước khi Restore)</small>`;
          populateRestorePreview(pkg, html, '✓ Đã nạp bản Rollback: ' + fName);
          $('bkRestoreInfo')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch (err) {
          alert('Không tải được bản Rollback: ' + err.message);
        } finally {
          rbBtn.disabled = false;
        }
      }
    });
  }

  document.addEventListener('DOMContentLoaded', initEvents);
  window.AdminBackup = { load };
})();
