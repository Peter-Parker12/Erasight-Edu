/**
 * ERASIGHT ADMIN — "Email chung" tab.
 * Sender account (SMTP), CC list, the three general templates (lead / material / event registration) and the send log.
 * Talks to /api/admin/outbound/* (outbound-mail.js). The per-event emails ("Email theo lịch") are a separate card.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const HDR = { 'X-Requested-With': 'erasight-admin' };
  const JSON_HDR = Object.assign({ 'Content-Type': 'application/json' }, HDR);
  const BASE = '/api/admin/outbound';

  const TEMPLATE_INFO = {
    lead: { name: 'Đăng ký khoá học (tạo lead)', hint: 'Gửi ngay sau khi lead đăng ký khoá học được tạo trong CRM.', vars: ['name', 'first_name', 'item'] },
    material: { name: 'Tải tài liệu', hint: 'Gửi sau khi người dùng yêu cầu tải tài liệu và lead được tạo trong CRM.', vars: ['name', 'first_name', 'item'] },
    event_registration: { name: 'Đăng ký sự kiện', hint: 'Gửi sau khi đăng ký sự kiện thành công và lead được tạo trong CRM. Thay thế email xác nhận cũ của từng sự kiện.', vars: ['name', 'first_name', 'event_title', 'event_date', 'event_time', 'event_mode', 'event_location', 'join_link'] },
  };
  const STATUS_LABEL = { sent: 'Đã gửi', pending: 'Đang chờ', failed: 'Thất bại', unknown: 'Không rõ' };
  const TPL_KEYS = Object.keys(TEMPLATE_INFO);

  let settings = null;
  const templates = {};

  async function api(path, opts = {}) {
    const res = await fetch(BASE + path, Object.assign({ credentials: 'same-origin' }, opts));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Lỗi ' + res.status));
    return data;
  }

  function showMsg(text, kind) {
    const el = $('obMsg');
    if (!el) return;
    el.hidden = false;
    el.className = 'ob-status' + (kind ? ' ' + kind : '');
    el.textContent = text;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return isNaN(d) ? '—' : d.toLocaleString('vi-VN', { hour12: false });
  }

  // ---- Sender -----------------------------------------------------------------------------------
  function applyProvider() {
    const p = $('obProvider').value;
    const custom = p === 'custom';
    $('obCustomHost').hidden = !custom;
    $('obCustomPort').hidden = !custom;
    const hint = $('obFromHint');
    if (hint) hint.textContent = p === 'custom'
      ? 'Địa chỉ người gửi hiển thị trong email (From).'
      : 'Với Gmail/Outlook, địa chỉ này phải trùng tài khoản đăng nhập bên dưới.';
  }

  function fillSettings(s) {
    $('obProvider').value = s.provider || 'custom';
    $('obFrom').value = s.from || '';
    $('obFromName').value = s.fromName || '';
    $('obUser').value = s.user || '';
    $('obHost').value = s.host || '';
    $('obPort').value = s.port || 587;
    $('obSecure').checked = !!s.secure;
    $('obPassword').value = '';
    $('obPassword').placeholder = s.hasPassword ? 'Đã lưu — để trống để giữ nguyên' : 'Nhập mật khẩu hoặc mật khẩu ứng dụng';
    $('obPassHint').textContent = s.hasPassword ? 'Đã có mật khẩu được lưu (mã hoá, không hiển thị lại).' : 'Chưa có mật khẩu.';
    $('obCc').value = (s.ccList || []).join(', ');
    applyProvider();
    const st = s.status || {};
    const tag = $('obStatusTag');
    if (tag) {
      tag.textContent = st.ready ? 'Sẵn sàng gửi' : 'Chưa sẵn sàng';
      tag.style.background = st.ready ? '#e8f6ef' : '';
      tag.style.color = st.ready ? '#17633a' : '';
    }
    if (!st.ready && st.problem) showMsg('Chưa gửi được: ' + st.problem, 'bad');
    else if (st.ready) showMsg('Cấu hình gửi hợp lệ.', 'ok');
    else showMsg('Chưa có cấu hình gửi.', '');
  }

  function readSettingsForm() {
    const body = {
      provider: $('obProvider').value,
      from: $('obFrom').value.trim(),
      fromName: $('obFromName').value.trim(),
      user: $('obUser').value.trim(),
      host: $('obHost').value.trim(),
      port: Number($('obPort').value) || 587,
      secure: $('obSecure').checked,
      ccList: $('obCc').value,
    };
    const pass = $('obPassword').value;
    if (pass) body.password = pass;
    return body;
  }

  async function saveSettings(extra) {
    const body = Object.assign(readSettingsForm(), extra || {});
    const data = await api('/settings', { method: 'PUT', headers: JSON_HDR, body: JSON.stringify(body) });
    settings = data.settings;
    fillSettings(settings);
    showMsg('Đã lưu cấu hình.', 'ok');
  }

  // ---- Templates --------------------------------------------------------------------------------
  function renderTemplates() {
    const host = $('obTemplates');
    if (!host) return;
    host.innerHTML = TPL_KEYS.map((key) => {
      const info = TEMPLATE_INFO[key];
      const t = templates[key] || { enabled: false, subject: '', body: '' };
      return `
        <div class="ob-tpl" data-key="${key}">
          <div class="ob-tpl-head">
            <strong>${esc(info.name)}</strong>
            <label><input type="checkbox" data-role="enabled" ${t.enabled ? 'checked' : ''}> Bật gửi</label>
          </div>
          <p class="ob-hint">${esc(info.hint)}</p>
          <div class="form-group-clean" style="margin-top:8px;">
            <label>Tiêu đề</label>
            <input type="text" data-role="subject" maxlength="300" value="${esc(t.subject)}">
          </div>
          <div class="form-group-clean" style="margin-top:8px;">
            <label>Nội dung (mỗi đoạn cách nhau một dòng trống)</label>
            <textarea data-role="body" rows="7">${esc(t.body)}</textarea>
            <div class="ob-chips">${info.vars.map((v) => `<button type="button" class="ob-chip" data-insert="{{${v}}}">{{${v}}}</button>`).join('')}</div>
          </div>
          <div class="ob-row">
            <button type="button" class="crm-btn accent" data-role="save">Lưu mẫu</button>
            <span class="ob-hint" data-role="tplMsg"></span>
          </div>
        </div>`;
    }).join('');
    const enabledCount = TPL_KEYS.filter((k) => templates[k] && templates[k].enabled).length;
    const badge = $('sideOutboundCount');
    if (badge) badge.textContent = String(enabledCount);
  }

  function bindTemplates() {
    const host = $('obTemplates');
    if (!host || host.dataset.bound) return;
    host.dataset.bound = '1';
    host.addEventListener('click', async (ev) => {
      const card = ev.target.closest('.ob-tpl');
      if (!card) return;
      const key = card.dataset.key;
      const ins = ev.target.closest('[data-insert]');
      if (ins) {
        const ta = card.querySelector('[data-role="body"]');
        const tok = ins.dataset.insert;
        const s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
        const e = ta.selectionEnd == null ? ta.value.length : ta.selectionEnd;
        ta.value = ta.value.slice(0, s) + tok + ta.value.slice(e);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = s + tok.length;
        return;
      }
      if (ev.target.closest('[data-role="save"]')) {
        const msg = card.querySelector('[data-role="tplMsg"]');
        const payload = {
          enabled: card.querySelector('[data-role="enabled"]').checked,
          subject: card.querySelector('[data-role="subject"]').value,
          body: card.querySelector('[data-role="body"]').value,
        };
        msg.textContent = 'Đang lưu…';
        try {
          const data = await api('/templates/' + key, { method: 'PUT', headers: JSON_HDR, body: JSON.stringify(payload) });
          templates[key] = data.template;
          msg.textContent = 'Đã lưu.';
          renderTemplates();
        } catch (e) { msg.textContent = e.message; }
      }
    });
  }

  // ---- Log --------------------------------------------------------------------------------------
  async function loadLog() {
    const body = $('obLogBody');
    if (!body) return;
    const q = new URLSearchParams();
    if ($('obLogTpl').value) q.set('template', $('obLogTpl').value);
    if ($('obLogStatus').value) q.set('status', $('obLogStatus').value);
    q.set('limit', '100');
    try {
      const data = await api('/log?' + q.toString());
      const rows = data.entries || [];
      body.innerHTML = rows.length ? rows.map((r) => {
        const st = r.status || '';
        const title = r.error ? ` title="${esc(r.error)}"` : '';
        return `<tr>
          <td>${esc(fmtTime(r.sentAt || r.queuedAt))}</td>
          <td>${esc((TEMPLATE_INFO[r.template] || { name: r.template }).name)}</td>
          <td>${esc(r.to)}</td>
          <td>${esc(r.subject)}</td>
          <td><span class="ob-st ${esc(st)}"${title}>${esc(STATUS_LABEL[st] || st)}</span></td>
        </tr>`;
      }).join('') : '<tr><td colspan="5">Chưa có email nào được gửi qua mục này.</td></tr>';
    } catch (e) {
      body.innerHTML = `<tr><td colspan="5">${esc(e.message)}</td></tr>`;
    }
  }

  // ---- Public -----------------------------------------------------------------------------------
  async function load() {
    try {
      const [s, t] = await Promise.all([api('/settings'), api('/templates')]);
      settings = s.settings;
      fillSettings(settings);
      for (const tpl of t.templates) templates[tpl.key] = tpl;
      renderTemplates();
      await loadLog();
    } catch (e) {
      showMsg('Không tải được cấu hình: ' + e.message, 'bad');
    }
  }

  function init() {
    if (!$('paneOutbound')) return;
    $('obProvider').addEventListener('change', applyProvider);
    $('obSaveSettings').addEventListener('click', () => saveSettings().catch((e) => showMsg(e.message, 'bad')));
    $('obSaveCc').addEventListener('click', () => saveSettings().catch((e) => showMsg(e.message, 'bad')));
    $('obClearPass').addEventListener('click', () => {
      if (!confirm('Xoá mật khẩu SMTP đã lưu? Email sẽ không gửi được cho tới khi nhập lại.')) return;
      saveSettings({ clearPassword: true }).catch((e) => showMsg(e.message, 'bad'));
    });
    $('obTestBtn').addEventListener('click', async () => {
      const to = $('obTestTo').value.trim();
      if (!to) return showMsg('Nhập email nhận thử.', 'bad');
      showMsg('Đang gửi thử…', '');
      try {
        await api('/test', { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ to }) });
        showMsg('Đã gửi email thử tới ' + to + '. Kiểm tra hộp thư (cả mục spam).', 'ok');
      } catch (e) { showMsg('Gửi thử thất bại: ' + e.message, 'bad'); }
    });
    $('obLogRefresh').addEventListener('click', loadLog);
    $('obLogTpl').addEventListener('change', loadLog);
    $('obLogStatus').addEventListener('change', loadLog);
    bindTemplates();
  }

  window.AdminOutbound = { load };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
