// Client for the custom CRM (Next.js app with Prisma, in the ~/Downloads/twenty folder). API guide: crm.erasight.net → Settings → API.
// Zero dependencies. Config: CRM_URL (e.g. https://crm.example.com) and CRM_API_KEY (Bearer key from the CRM's Settings → API).
// Leads are stored flat; courses are linked by ID (POST /api/leads/:id/courses).
'use strict';

const LEAD_FIELDS = ['name', 'email', 'phone', 'phoneCountryCode', 'phoneCallingCode', 'status', 'leadType', 'source',
  'requestedItem', 'requestedDocument', 'requestedEvent', 'utmTags', 'utmTagList', 'channel', 'emailOptOut', 'notes'];

// Phone in the same format the CRM import wrote: calling code + national digits, e.g. "+84901234567".
function phoneFields(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+84')) d = d.slice(3);
  else if (d.startsWith('84') && d.length >= 11) d = d.slice(2);
  else if (d.startsWith('0')) d = d.slice(1);
  if (!d) return { phone: null, phoneCountryCode: null, phoneCallingCode: null };
  return { phone: '+84' + d, phoneCountryCode: 'VN', phoneCallingCode: '+84' };
}

module.exports = function init({ env = process.env } = {}) {
  const BASE = String(env.CRM_URL || '').trim().replace(/\/+$/, '');
  const KEY = String(env.CRM_API_KEY || '').trim();
  const ready = () => !!(BASE && KEY);

  async function call(method, path, body) {
    if (!ready()) throw Object.assign(new Error('CRM_URL / CRM_API_KEY chưa được cấu hình'), { status: 503 });
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`CRM ${method} ${path} -> ${res.status} ${text.slice(0, 200)}`), { status: res.status });
    return text ? JSON.parse(text) : {};
  }

  // fields: the flat lead fields. Phone is normalised here, so callers pass the raw form value.
  async function createLead(fields) {
    const body = {};
    for (const k of LEAD_FIELDS) if (fields[k] !== undefined) body[k] = fields[k];
    const p = phoneFields(fields.phone);
    Object.assign(body, p);
    body.email = body.email ? String(body.email).trim().toLowerCase() : null;
    // Leads that come from the website are tagged WEBSITE (the CRM's API guide uses this for web forms)
    if (body.channel === undefined) body.channel = 'WEBSITE';
    return call('POST', '/leads', body);
  }

  return {
    ready,
    phoneFields,
    createLead,
    linkCourse: (leadId, courseId) => call('POST', `/leads/${encodeURIComponent(leadId)}/courses`, { courseId }),
    listCourses: () => call('GET', '/courses'),
    listLeads: () => call('GET', '/leads'),
    patchLead: (leadId, fields) => call('PATCH', `/leads/${encodeURIComponent(leadId)}`, fields),
  };
};
