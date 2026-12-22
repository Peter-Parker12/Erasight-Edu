# Erasight Academy website: project knowledge

Read this before changing anything. It describes what the site does, how it is built and deployed, what is still in progress, and the rules the owner has asked us to follow. Keep it up to date when something material changes.

Owner: Peter Tran (Git user "Peter Tran"; the owner's personal details are not recorded here).
Language: the public site and admin copy are in Vietnamese. Code comments are mostly English, some Vietnamese. Write user-facing copy in Vietnamese unless told otherwise.

---

## 1. What the site is

Erasight Academy (`academy.erasight.net`) sells short, hands-on training programmes: AI marketing automation, no-code workflows, and English interview preparation. It also runs free events, offers free downloadable learning materials, and publishes student showcases and a blog.

Main goals: take course enrolments, collect leads, run event registration and reminder emails, and give the team admin tools to manage all of it.

---

## 2. Feature list

### Public pages
| Path | What it is |
|---|---|
| `/` | Redirects to `/Homepage` (served by `index.html`) |
| `/Homepage` | Landing page: hero, about, stats, course cards, enrolment form |
| `/giang-vien` | Instructors page (`giang-vien.html`, with `giang-vien/` assets) |
| `/san-pham-hoc-vien` | Student showcases (`san-pham-hoc-vien.html`) |
| `/hoi-dap` | FAQ and enrolment form (`hoi-dap.html`) |
| `/blog`, `/blog-<slug>` | Blog list and post (`blog.html`, `blog-post.html`); posts come from headless WordPress |
| `/tai-lieu-ai` | Learning materials library (`tai-lieu-ai.html`): downloadable documents with a request form |
| `/su-kien` | Events list, rendered on the server (`events.js`) |
| `/su-kien-<slug>` | Event detail page, rendered on the server (`su-kien-chi-tiet.html` template) |
| `/khao-sat/<eventId>/<token>` | Post-event survey page (`surveys.js`) |
| `/s/<slug>` | Short link redirect (`short-links.js`) |
| `/huy-dang-ky-email` | Unsubscribe from event/marketing emails (HMAC-signed link) |
| `/dieu-khoan-su-dung`, `/chinh-sach-quyen-rieng-tu`, `/chinh-sach-hoc-lai`, `/chinh-sach-thanh-toan` | Legal pages |

### Public interactions
- **Course enrolment** (`POST /api/enroll`): name, phone, email and one or more courses. Creates a lead in the CRM and fires the `generate_lead` analytics event on success. Form in `assets/js/main.js`; also in `hoi-dap.html`.
- **Event registration** (`POST /api/events/<id>/register`): registration popup on `/su-kien`. Saved locally in `event-registrations.jsonl` and sent to the CRM. Duplicate-registration check is commented out for testing (see section 9).
- **Material request** (`POST /api/documents/<id>/request`): visitor gives name, phone and email, gets a 7-day access cookie, and can download. Creates a lead of type `MATERIAL_DOWNLOAD`.
- **Document download** (`GET /api/documents/<id>/download`): needs the access cookie. Served as an attachment.
- **Cookie banner and consent** (`assets/js/tracking.js`): two separate choices, UTM tracking and Google Analytics. Stored under `erasight_consent_v2`. GTM only loads after the visitor accepts analytics.
- **UTM capture**: utm parameters are stored (90 days) only with consent and attached to leads.
- **Survey submission** (`/api/survey/...`): responses are stored by the server.
- **Unsubscribe**: signed link writes to `email-optout.json` and sets `emailOptOut` on the CRM lead.

### Admin (`/admin`, password-protected)
Login uses `ADMIN_PASSWORD`; the session is an HMAC-signed cookie valid for 12 hours. All mutating admin requests must send the header `X-Requested-With: erasight-admin`.

Tabs in `admin.html` (JS in `assets/js/admin.js`):
1. **Tài liệu** (materials): upload document files (PDF, Office, CSV, TXT, ZIP, RAR, PPT; max 25 MB) and cover images (PNG, JPG, WEBP; max 3 MB), add link-only materials, edit title and description, set views, publish or hide. A document is published only when it has a file or link and a cover.
2. **Sản phẩm học viên** (showcases): student project videos and images, avatars, thumbnails.
3. **Sự kiện** (events): create and edit events (title, date, time in Vietnam time, mode, location, description, banner, registration popup, custom extra fields), registration counts, UTM links, confirmation and Zalo settings, sending report, and the survey tab. Also the "Email theo lịch" card (scheduled event emails, see section 6).
4. **Sao lưu & Khôi phục** (backup): download a ZIP of all data and resource files; restore with live reload. Document files are included only while they are on local disk (see section 7).

Other admin tools:
- **Short links** (`/api/admin/short-links`): create and rename short links, list them, and see click counts.
- **Surveys** (`/api/admin/events/<id>/survey`): preview, test links, results, and an overall summary.
- **MCP server** (`POST /mcp`, `mcp.js`): an admin tool API for an AI assistant, authenticated with `MCP_TOKEN` in a Bearer header. Tools cover events, emails, short links, showcases, documents, and surveys.

### Integrations
- **CRM**: leads, courses, students, opt-outs. See section 4.
- **Moodle**: course IDs (`moodleCourseId`) map site courses to LMS courses. Used for matching enrolments; the site does not call Moodle directly in the code we reviewed.
- **WordPress (headless)**: blog posts (`WP_API_URL`, tag `WP_POST_TAG`). Rendered server-side for SEO by `blog-ssr.js`.
- **Google Tag Manager / GA4**: container `GTM_ID`; GA4 measurement ID is set inside GTM. Events: `generate_lead` (lead_type, item_id).
- **Email sending**: all mail is sent by the server itself over SMTP (`mail-smtp.js`). Two accounts: the general mails (lead, material, event registration) use the admin "Email chung" sender (`outbound-mail.js`); the per-event schedule uses the `MAIL_*` env account (`event-mailer.js`). Optional DKIM. See section 6.
- **Object storage**: local disk (default) or S3-compatible bucket (`STORAGE_BACKEND=s3`). See section 7.

---

## 3. Architecture

- **Runtime**: Node.js, zero npm dependencies. `server.js` is a single HTTP server. Feature modules are plain files initialised with dependencies passed in.
- **Modules**:
  - `server.js`: routing, static files, page aliases, CRM helpers, enrolment, WebP switch, cache-busting of local CSS/JS URLs (adds `?v=<hash>`).
  - `documents.js`: materials library, admin document API, access cookies, material requests.
  - `events.js`: events, registrations, event pages.
  - `event-mailer.js`: scheduled event emails (plan, ledger, opt-outs, admin API, unsubscribe page). Large file; read the header comment first.
  - `mail-smtp.js`: SMTP client (Gmail/Outlook presets, custom relay, direct MX delivery), message builder, DKIM signing.
  - `email-html.js`: HTML sanitiser for email bodies and helpers.
  - `surveys.js`: post-event surveys.
  - `showcases.js`: student showcases.
  - `short-links.js`: short links.
  - `attribution.js`: UTM parsing, channel/source codes, lead field mapping (`leadType`, `source`, `utmTagList`).
  - `backup.js`: DATA_DIR backup and restore.
  - `storage.js`: file storage (local or S3, SigV4 signing implemented with `node:crypto`).
  - `blog-ssr.js`: server-rendered blog pages.
  - `mcp.js`: MCP admin endpoint.
- **Front end**: plain HTML, CSS and JS in `assets/`. Components (header, footer) are loaded by `assets/js/components.js`.
- **Data directory** (`DATA_DIR`, default `./data`; a Docker volume in production). Files:
  - `documents.json` (materials metadata), `files/`, `covers/`
  - `showcases.json`, `showcases/`
  - `events.json`, `events/`, `event-registrations.jsonl`, `email-images/`
  - `email-ledger.jsonl`, `email-optout.json`, `send-log.jsonl`
  - `failed-leads.jsonl` (leads that failed to reach the CRM, kept for manual recovery)
  - `tmp/` (upload staging)
- **Deployment**: Docker (`Dockerfile`, `docker-compose.yml`), container port `4232`. Production runs on a VPS at `157.66.80.117` (Ubuntu, Docker, UFW). Public access is through a Cloudflare Tunnel (`cloudflared`) mapping `academy.erasight.net` to `http://localhost:4232`. Cloudflare tunnel token is kept in `/etc/cloudflared/token`; never commit or paste it.
- **Dockerfile COPY list**: every server-side `.js` file must be listed in the Dockerfile, or the container will fail. Current list includes `server.js backup.js documents.js storage.js showcases.js blog-ssr.js events.js event-mailer.js email-html.js mcp.js short-links.js mail-smtp.js surveys.js attribution.js *.html`, plus `assets` and `components`.

---

## 4. CRM

Two CRM systems are involved:

1. **Former CRM (Twenty), removed.** The site and the server no longer call Twenty, and no Twenty workflow sends mail. The data was imported into the custom CRM with `scripts/migrate-from-twenty.ts`.
2. **Custom CRM.** A Next.js + Prisma app in `~/Downloads/twenty` (the folder name is historical). Its API is under `/api`, authenticated with `Authorization: Bearer <API key>` created in the CRM's Settings → API.

CRM API used or expected by the site:
- `POST /api/leads` (flat fields: `name`, `email`, `phone`, `phoneCountryCode`, `phoneCallingCode`, `status`, `leadType`, `source`, `requestedItem`, `requestedDocument`, `requestedEvent`, `utmTags`, `utmTagList`, `emailOptOut`, `channel`, `notes`)
- `GET /api/leads` (returns all leads in one response, no pagination)
- `PATCH /api/leads/<id>` (accepts `emailOptOut`, `status`, `notes`, and the fields above)
- `GET /api/courses` (course fields include `moodleCourseId`, `name`, `startDate`)
- `POST /api/leads/<id>/courses` with `{ courseId }` to link a lead to a course
- `GET|POST /api/students`, `GET|PATCH /api/students/<id>`

**Migration status:** data import is done. The site now talks to the custom CRM only: `crm.js` (config `CRM_URL`, `CRM_API_KEY`, the key is sent as Bearer) is used by enrolment (`server.js`), material requests (`documents.js`), event registration (`events.js`) and the lead list and opt-out mirror of the per-event mailer (`event-mailer.js`). Leads created from the website use `channel: WEBSITE`. The Twenty helper is gone; `TWENTY_URL` and `TWENTY_API_KEY` are no longer read. The site still does not read the CRM's `Settings → API` page without signing in, so the endpoint list above comes from the CRM source (`src/app/(app)/settings/ApiTab.tsx`).

Lead phone format: the import stores `phone` as calling code + digits, e.g. `+84901234567`, with `phoneCountryCode` `VN` and `phoneCallingCode` `+84`. New leads should use the same format.

Course matching: the site maps course IDs (from the enrolment form, which holds Moodle course IDs) to CRM courses by `moodleCourseId`. If a course in the CRM has no `moodleCourseId`, enrolment for that course fails with "Unknown course".

---

## 5. Analytics and consent

- Consent banner choices: UTM (`utm`) and analytics (`analytics`), saved as `erasight_consent_v2`, valid 12 months.
- GTM loads only after analytics is accepted. Before that, Consent Mode defaults are `denied`.
- GTM container in use: `GTM-TJ7F5HB9`. GA4 property: a new GA4 property was being created to replace `G-JWK8L1CF0X`; check the status with the owner before assuming which one is live.
- Event `generate_lead` (lead_type, item_id) fires on successful enrolment (`assets/js/main.js`), event registration (`assets/js/su-kien.js`) and material download (`assets/js/tai-lieu-ai.js`).
- GTM container (v3) live tags: `GA4 - Configuration` (All Pages), `GA4 - generate_lead` (trigger `Form - generate_lead`), DLV variables `lead_type` and `item_id`.
- The privacy policy section 7 describes GA4 and UTM. It still needs legal review.

---

## 6. Email

### Current senders
| Email | Sender today | Trigger |
|---|---|---|
| Material thank-you | Website `outbound-mail.js`, template `material` (admin "Email chung") | Lead created in CRM with type `MATERIAL_DOWNLOAD`; log keeps `docId` |
| Course confirmation | Website `outbound-mail.js`, template `lead` | Lead created in CRM with type `COURSE_REGISTRATION` |
| Event registration | Website `outbound-mail.js`, template `event_registration` (replaces the per-event confirmation while on) | Lead created in CRM with type `EVENT_REGISTRATION` |
| Welcome | Not sent by the site any more. The only sender was the Twenty workflow "Registration Success Email", now off. A replacement is an open item. | — |
| Scheduled event emails | `event-mailer.js`, sent by the server itself with the `MAIL_*` account, to leads read from the CRM | Admin schedule in "Email theo lịch" |
| Course start reminder | Never sent (the old Twenty workflow had no send step) | — |
| Event registration confirmation | The general `event_registration` template (admin "Email chung"). The per-event `on_register` / confirm mails are skipped while it is on. | — |

### Scheduled event emails (`event-mailer.js`)
- Per event: a seeding sequence (emails at hour offsets from a start time), an optional "last call" (the final seeding email), notification emails (`on_register`, `at`, `before`), and a last notification sent to people who register after the last call.
- Audiences: `all` (every lead) or `registered` (leads for this event). `skipRegistered` drops registrants from the sequence.
- Personalisation placeholders: `{{name}}`, `{{first_name}}`, `{{email}}`, `{{requested_item}}`, `{{event_title}}`, `{{event_date}}`, `{{event_time}}`, `{{event_mode}}`, `{{event_location}}`, `{{join_link}}`, `{{event_url}}`.
- Delivery is at-most-once: a send is claimed, and written to the ledger before the response.
- Opt-outs: `email-optout.json`, and the CRM lead's `emailOptOut` is set on unsubscribe.
- Per-send daily cap `MAIL_DAILY_CAP` (default 450 for Gmail/Outlook presets, 1000 otherwise). Batch cap `MAIL_BATCH_MAX` (default 50).
- Admin test sends are queued for the next run.

### Sending account for the per-event schedule (`MAIL_*` env)
- `MAIL_PROVIDER`: `gmail` or `outlook` (app password; From must equal the login), `custom` (`MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`, `MAIL_SMTP_SECURE`), or empty (deliver straight to recipients' MX, needs port 25 outbound, usually blocked by VPS providers).
- DKIM: `DKIM_KEY_FILE`, `DKIM_SELECTOR`, `DKIM_DOMAIN`.

### Pending decision
Done: all mail goes out from the server. General mails use the admin "Email chung" sender. Open: a replacement for the welcome email when a student is created (was a Twenty workflow); one sender config instead of two; per-material analytics in the Tài liệu tab (not built; the send log records `docId`).

---

## 7. Storage

- `STORAGE_BACKEND=local` (default): document files and covers stay in `DATA_DIR/files` and `DATA_DIR/covers`.
- `STORAGE_BACKEND=s3`: files go to a private S3-compatible bucket with keys `files/<id>.<ext>` and `covers/<id>.<ext>`. Configure with `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and optionally `S3_ENDPOINT` (for R2 or MinIO).
- Migration: `node storage.js migrate` copies local files to the bucket. It is safe to re-run. Not yet run in production.
- Downloads still stream through the server (gated by the access cookie).
- Implemented and tested against a fake S3 server and AWS's published SigV4 example. Not yet tested against a real bucket.
- Limitation: the backup feature in admin does not include document files once they are in S3.

---

## 8. Configuration

Set in `.env` (see `.env.example`); `docker-compose.yml` passes them to the container. Values are secrets unless noted. Never commit `.env`.

| Variable | Purpose |
|---|---|
| `PORT` | Default 4232 |
| `DATA_DIR` | Data folder (default `./data`) |
| `SITE_URL` | Public URL, default `https://academy.erasight.net` |
| `CRM_URL`, `CRM_API_KEY` | Custom CRM (leads, courses, students). Key from the CRM's Settings → API |
| `MAIL_SECRET_KEY` | Optional key that encrypts the SMTP password saved in "Email chung" |
| `WP_API_URL`, `WP_POST_TAG` | Headless WordPress blog |
| `GTM_ID` | Google Tag Manager container ID (e.g. `GTM-TJ7F5HB9`); empty disables Google tags |
| `ADMIN_PASSWORD` | Admin login (leave empty to disable admin) |
| `SESSION_SECRET` | Signs admin and access cookies; set in production so cookies survive restarts |
| `MCP_TOKEN` | Bearer token for the MCP endpoint |
| `ACCESS_DAYS` | Material access cookie lifetime (default 7) |
| `MAX_DOC_MB`, `MAX_COVER_MB` | Upload limits (defaults 25 and 3) |
| `STORAGE_BACKEND`, `S3_*` | File storage (section 7) |
| `MAIL_PROVIDER`, `MAIL_SMTP_*`, `MAIL_FROM`, `MAIL_FROM_NAME`, `MAIL_DAILY_CAP`, `MAIL_BATCH_MAX`, `MAIL_TICK_SECONDS`, `MAIL_MAX_ATTEMPTS`, `INTERNAL_COPY_EMAILS` | Email (section 6) |
| `DKIM_KEY_FILE`, `DKIM_SELECTOR`, `DKIM_DOMAIN` | DKIM signing |

---

## 9. Known issues and open items

- **Enrolment returned HTTP 500** on the live site in an earlier test (under Twenty). The cause was not confirmed. Check `enroll failed` in the server log and the `CRM_URL` / `CRM_API_KEY` values.
- **Duplicate event registration rule is disabled** for testing: `TODO(TESTING)` in `events.js` (around the `keysOf(rec).some` check). Re-enable before production use.
- **Survey for event `4f67b9ebd73dc069`** is open but not configured; no responses yet.
- **Workshop date**: the material email previously referred to a workshop on 27.11 (now removed from the email). No current workshop date is recorded.
- **`mcp.js` has an uncommitted change** that the owner did not want committed. Leave it alone unless asked.
- **Consent and privacy text** needs legal review.
- **Twenty workspace**: delete its workflows (course, material, event, welcome, scheduled events, course reminder) and then the workspace. The website no longer depends on it.
- **Admin backup** does not include S3-stored documents.
- **Registration source label**: events show `registrationSource: 'crm'` when counts come from the CRM.

---

## 10. Working rules (from the owner)

- Commit and push only when asked. When asked, commit only the files changed for that task. Do not include `.claude/` or the unrelated `mcp.js` change unless asked.
- Commit messages end with: `Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>`. Pull request descriptions end with: `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Do not paste secrets (SSH passwords, API keys, tunnel tokens) into chat or commit them. Remove them from pasted logs before using them.
- Do not delete the other tunnel `Erasight-consulting` (it serves other live hostnames).
- Do not enable scheduled email sending until the email ledger has been restored and reviewed.
- Before deleting or overwriting data on the server, back it up and confirm with the owner.
- Explain outward-facing or hard-to-reverse actions (pushing to production, sending real emails, deleting CRM records) before doing them, unless the owner has clearly asked.
- The owner prefers plain, direct answers. When giving steps, number them and say where to click.

---

## 11. Useful commands (on the VPS, in the project folder)

```
git pull
docker compose up -d --build          # rebuild and restart after code changes
docker compose up -d                  # reload .env changes
docker compose logs --tail=100        # recent server logs
docker compose exec erasight-edu node storage.js migrate   # copy files to S3 (when configured)
```

Backup of the data volume (volume name `erasight-edu_erasight-data`):

```
docker run --rm -v erasight-edu_erasight-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/erasight-data-$(date +%F).tar.gz -C /data .
```

Local checks:

```
node --check server.js               # syntax check
curl -s -o /dev/null -w "%{http_code}\n" https://academy.erasight.net/Homepage
```

---

## 12. Glossary

- **Lead**: a person who submitted a form (enrolment, material request, event registration). Types: `COURSE_REGISTRATION`, `MATERIAL_DOWNLOAD`, `EVENT_REGISTRATION`, `OTHERS`.
- **Student**: a lead who has converted (created in the CRM when a lead is marked CONVERTED).
- **Material** (`tài liệu`): a downloadable file or link in the Tài liệu library.
- **Event** (`sự kiện`): a webinar or workshop with registration, banner, page, schedule and survey.
- **Seeding sequence**: a series of promotional emails for an event.
- **Last call**: the final seeding email that urges registration.
- **Last notification**: a single email sent to people who register after the last call.
- **UTM**: campaign parameters (utm_source, utm_campaign, etc.) captured with consent and stored with the lead.
- **DATA_DIR**: the folder (Docker volume in production) holding all JSON data, logs and uploaded files.
