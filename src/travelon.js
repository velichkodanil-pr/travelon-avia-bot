// AviaClient — wraps a Playwright browser to reproduce the manual AVIA workflow:
//   login -> open requests -> per supplier (DRCT / Tickets.ua / Fly One Avia /
//   Skyup): filter by supplier + statuses, clear date filters, list TODAY'S
//   requests -> per request: open chat, choose Department "Авіа" + the
//   regular-flight subject, WAIT for the auto-filled text, verify it contains
//   the expected phrase, confirm it was not already sent, then click Send.
//
// Login + chat-composer selectors are copied from the proven transfer bot.
import path from 'node:path';
import { chromium } from 'playwright';
import { config, sel, ALREADY_SENT_PATTERNS } from './config.js';
import { log } from './logger.js';
import { readJournal, journalOptions, compareRows, BundleIds, LIST_PAGE } from './journal.js';
import { shiftDmy } from './journal.js';

export function todayISOInTz(tz) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date()); // en-CA -> YYYY-MM-DD
}

// "2026-10-01" -> "2026-09-30" (the calendar day before; pure date maths, no
// time zone involved). For testing.
export function prevDayISO(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// "17.06.2026 15:20:23" or "17.06.2026" -> "2026-06-17"
export function ddmmyyyyToISO(d) {
  const m = d && d.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build a loose, case-insensitive regex for a supplier NAME so it matches the
// dropdown label even with extra words/punctuation (e.g. "Tickets.ua" ->
// /Tickets.*ua/i, "Fly One Avia" -> /Fly.*One.*Avia/i). Exported for testing.
export function buildSupplierRe(name) {
  return new RegExp(escapeRe(name).replace(/\\\.|\s+/g, '.*'), 'i');
}

// True if a dropdown label matches a configured supplier name (exact, loose
// regex, or substring). Exported for testing.
export function supplierLabelMatches(name, label) {
  const n = String(name).toLowerCase();
  const l = String(label || '').toLowerCase();
  if (l === n) return true;
  if (buildSupplierRe(name).test(label || '')) return true;
  return l.includes(n);
}

// Build a case-insensitive regex for an excluded HOTEL name. Whitespace and
// "&" are flexible ("Work&Travelon" == "Work & Travelon") and the match is
// word-bounded so "ON TRIP" never fires on "ON TRIPLE ROOM". For testing.
export function buildHotelExcludeRe(name) {
  const core = escapeRe(String(name).trim())
    .replace(/\s+/g, '\\s+')
    .replace(/&/g, '\\s*&\\s*');
  return new RegExp('\\b' + core + '\\b', 'i');
}

// Return the first configured hotel name found in `text`, else null. Used as a
// hard "do not send" gate, so it is matched against the whole request row.
export function matchedExcludedHotel(text, names) {
  const t = String(text || '');
  for (const n of names || []) {
    if (n && buildHotelExcludeRe(n).test(t)) return n;
  }
  return null;
}

// --- booking status --------------------------------------------------------
// A cancelled booking must NEVER get a message. Labels differ per UI language:
// EN "Canceled"/"Cancelled", UK "Анульовано"/"Скасовано", RU "Аннулировано"/
// "Отменено". For testing.
export const CANCEL_STATUS_RE = /cancel|анульов|аннул|скасов|отмен|відмін/i;

// True if a status label means "cancelled" — by CANCEL_STATUS_RE or by any
// configured substring (config.excludeStatuses). Empty status -> false.
export function isCancelledStatus(status, extra = []) {
  const s = String(status || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  if (CANCEL_STATUS_RE.test(s)) return true;
  const sl = s.toLowerCase();
  return (extra || []).some((x) => x && sl.includes(String(x).toLowerCase()));
}

// In the requests list the booking status is followed by the room status:
// "Нове бронювання Статус кімнати : New" (UK UI) / "Confirmed Room status : OK"
// (EN UI). The text BEFORE this marker is the booking status.
export const ROW_STATUS_MARKER_RE = /Room status|Статус кімнати|Статус номера/i;

// Status-cell text -> booking status ('' when the marker is absent). For testing.
export function splitRowStatus(cellText) {
  const t = String(cellText || '');
  if (!ROW_STATUS_MARKER_RE.test(t)) return '';
  return t.split(ROW_STATUS_MARKER_RE)[0].replace(/\s+/g, ' ').trim();
}

// Status-filter options [{ value, label }] -> ids for the SERVER-SIDE list
// filter. Cancelled is ALWAYS dropped: by id (`excludeIds`, "5" = Анульовано),
// by label (CANCEL_STATUS_RE) or by an `exclude` substring. Empty `allow` =
// every remaining status; otherwise each allow label resolves exact-first, then
// by substring. Returns { ids, dropped: ["label=id"], missing: [allow labels] }.
// For testing.
export function pickStatusIds(options, { allow = [], exclude = [], excludeIds = [] } = {}) {
  const exIds = (excludeIds || []).map((x) => String(x).trim()).filter(Boolean);
  const opts = (options || [])
    .map((o) => ({
      value: String((o && o.value) || '').trim(),
      label: String((o && o.label) || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((o) => o.value);
  const isOut = (o) => exIds.includes(o.value) || isCancelledStatus(o.label, exclude);
  const dropped = opts.filter(isOut).map((o) => `${o.label || '?'}=${o.value}`);
  const kept = opts.filter((o) => !isOut(o));
  if (!(allow || []).length) return { ids: kept.map((o) => o.value), dropped, missing: [] };
  const ids = [];
  const missing = [];
  for (const label of allow) {
    const l = String(label).toLowerCase();
    const hit =
      kept.find((o) => o.label.toLowerCase() === l) ||
      kept.find((o) => o.label.toLowerCase().includes(l));
    if (hit) {
      if (!ids.includes(hit.value)) ids.push(hit.value);
    } else missing.push(label);
  }
  return { ids, dropped, missing };
}

// Did the server apply our list filter? The list page re-renders its filter
// form with the ACTIVE filter, so the partner + selected statuses read back
// from the new page must equal what we submitted. For testing.
export function filterApplied(applied, partnerId, statusIds = []) {
  // stale = still the OLD document (submit did not navigate): its form holds our
  // own unsent edits, so it proves nothing.
  if (!applied || applied.stale || applied.partner == null) return false;
  if (String(applied.partner) !== String(partnerId)) return false;
  const want = (statusIds || []).map(String);
  if (want.length) {
    const got = new Set((applied.statuses || []).map(String));
    if (got.size !== want.length || !want.every((id) => got.has(id))) return false;
  }
  return true;
}

// "Prices by modules" rows -> the TRANSPORT row's amount in column `field`.
// Rows look like { label, gross_cost, operator_cost, agency_cost, client_cost }.
// NB Travelon naming: `gross_cost` is the NET column (нетто); BRUTTO ("Сума
// брутто" / Gross amount) is the sum of `agency_cost` — so the transport brutto
// is the Транспорт row's agency_cost. Label match covers UK/RU/EN UIs and never
// confuses "Трансфер"/"Transfer" with "Транспорт"/"Transport". A missing or zero
// value returns '' (caller must not send a blank/zero penalty). For testing.
export function pickTransportAmount(modules, field = 'agency_cost') {
  for (const m of modules || []) {
    const label = String((m && m.label) || '').trim();
    if (!/транспорт|transport/i.test(label)) continue;
    const v = String((m && m[field]) || '').trim();
    if (v && Number(v.replace(',', '.')) > 0) return v;
  }
  return '';
}

// Pick the dropdown option for a supplier NAME. An EXACT label match wins so
// similar names (e.g. "DRCT" 5848 vs "DRCT Euro Ryanair" 6921) can never
// resolve to each other's partner id; otherwise fall back to the loose
// matcher. Returns null when nothing matches. Exported for testing.
export function pickSupplierOption(name, opts) {
  const n = String(name).trim().toLowerCase();
  const list = opts || [];
  return (
    list.find((o) => String((o && o.label) || '').trim().toLowerCase() === n) ||
    list.find((o) => supplierLabelMatches(name, o && o.label)) ||
    null
  );
}

// Pegasus: replace the single " _ " placeholder ("штраф в розмірі _ євро")
// with the booking's Transport Net amount, decimal-comma formatted
// (810.43 -> 810,43). Returns { message, replaced }. Pure + unit-tested.
export function applyTransportNet(text, transportNet) {
  const message = String(text == null ? '' : text);
  if (!transportNet) return { message, replaced: false };
  const amt = String(transportNet).trim().replace(/\s/g, '').replace('.', ',');
  const out = message.replace(/(\s)_(\s)/, '$1' + amt + '$2');
  return { message: out, replaced: out !== message };
}

// Option text normalised for comparison: case, spacing and the slash style
// ("ТІКЕТСИ\ДРСТ" vs "ТІКЕТСИ/ДРСТ") do not matter.
function normLabel(s) {
  return String(s || '')
    .replace(/[\\/]+/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Pick the <option> for `label` from [{ v, t }]: the exact text first, then the
// normalised text, then the loose regex `re`, then a normalised substring.
// Placeholder options without a value are never picked. -> option or null.
// For testing.
export function pickOption(opts, label, re) {
  const list = (opts || []).filter((o) => o && String(o.v ?? '') !== '');
  const want = String(label || '').replace(/\s+/g, ' ').trim();
  const n = normLabel(want);
  return (
    (want && list.find((o) => o.t === want)) ||
    (n && list.find((o) => normLabel(o.t) === n)) ||
    (re && list.find((o) => re.test(o.t))) ||
    (n && list.find((o) => normLabel(o.t).includes(n))) ||
    null
  );
}

// True when `text` holds booking `id` as a whole number ("Заявка 72585",
// "Request 72585", "№72585" — never 172585 or 725851). For testing.
export function textHasId(text, id) {
  const s = String(id ?? '').trim();
  if (!/^\d+$/.test(s)) return false;
  return new RegExp(`(^|\\D)${s}(?!\\d)`).test(String(text || ''));
}

// True when one of the chat-feed messages (HTML: "<br>", tags, &nbsp;) is the
// AVIA regular-flight message — the same ALREADY_SENT_PATTERNS as the drawer
// scan. For testing.
export function feedHasAviaMessage(messages) {
  return (messages || []).some((m) => {
    const t = String(m ?? '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ');
    return ALREADY_SENT_PATTERNS.some((re) => re.test(t));
  });
}

export class AviaClient {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.listRows = null; // rows of the journal JSON; null = read the page
    this.listPage = 1;
    this.bundleIds = new BundleIds();
  }

  async init() {
    this.browser = await chromium.launch({
      headless: config.headless,
      slowMo: config.slowMo || undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    this.context = await this.browser.newContext({
      locale: 'uk-UA',
      timezoneId: config.tz,
      viewport: { width: 1400, height: 1000 },
    });
    this.context.setDefaultTimeout(config.navTimeout);
    this.page = await this.context.newPage();

    // Capture how the chat actually transmits (WS frame / fetch / XHR) so send
    // diagnostics are conclusive. Runs in every page before its own scripts.
    await this.context
      .addInitScript(() => {
        try {
          window.__sendlog = [];
          const push = (e) => {
            try { window.__sendlog.push(e); } catch (_) {}
          };
          const ws = WebSocket.prototype.send;
          WebSocket.prototype.send = function (d) {
            push('WS ' + String(d).slice(0, 140));
            return ws.apply(this, arguments);
          };
          const of = window.fetch;
          window.fetch = function (...a) {
            try {
              const o = a[1] || {};
              if ((o.method || 'GET').toUpperCase() !== 'GET')
                push('FETCH ' + (o.method || '') + ' ' + String((a[0] && a[0].url) || a[0]).slice(-40));
            } catch (_) {}
            return of.apply(this, a);
          };
          const xo = XMLHttpRequest.prototype.open;
          const xs = XMLHttpRequest.prototype.send;
          XMLHttpRequest.prototype.open = function (m, u) {
            this.__m = m;
            this.__u = u;
            return xo.apply(this, arguments);
          };
          XMLHttpRequest.prototype.send = function (b) {
            try {
              if ((this.__m || 'GET').toUpperCase() !== 'GET')
                push('XHR ' + this.__m + ' ' + String(this.__u).slice(-40));
            } catch (_) {}
            return xs.apply(this, arguments);
          };
        } catch (_) {}
      })
      .catch(() => {});
  }

  async close() {
    await this.browser?.close().catch(() => {});
  }

  // --- helpers --------------------------------------------------------------

  async firstExisting(selectors, { scope = this.page, timeout = 2500 } = {}) {
    const arr = Array.isArray(selectors) ? selectors : [selectors];
    const deadline = Date.now() + timeout;
    do {
      for (const s of arr) {
        const loc = scope.locator(s).first();
        if ((await loc.count().catch(() => 0)) > 0) return loc;
      }
      await this.page.waitForTimeout(150);
    } while (Date.now() < deadline);
    return null;
  }

  async screenshot(name) {
    if (!config.screenshotOnError) return;
    try {
      const file = path.join(config.dataDir, `${name}-${Date.now()}.png`);
      await this.page.screenshot({ path: file, fullPage: true });
      log.info('Saved screenshot:', file);
    } catch {
      /* ignore */
    }
  }

  // Select an <option>: read the options, pick one (pickOption: exact label,
  // normalised, regex, substring) and select it BY VALUE. Never
  // selectOption({ label }) — for a label that is not there it waits the whole
  // default timeout (45 s) before failing, which is what the live subject label
  // did on every send. The options are polled briefly because the subject list
  // renders only after the department is chosen.
  async selectOptionLoose(loc, exactLabel, re, { timeout = 6000 } = {}) {
    const deadline = Date.now() + timeout;
    let hit = null;
    for (;;) {
      const opts =
        (await loc
          .locator('option')
          .evaluateAll((os) =>
            os.map((o) => ({ v: o.value, t: (o.textContent || '').replace(/\s+/g, ' ').trim() }))
          )
          .catch(() => [])) || [];
      hit = pickOption(opts, exactLabel, re);
      if (hit || Date.now() >= deadline) break;
      await this.page.waitForTimeout(200);
    }
    if (!hit) return false;
    if (hit.t !== String(exactLabel || '').trim()) {
      log.info(`Option "${exactLabel}" not found as-is — selecting "${hit.t}".`);
    }
    await loc.selectOption({ value: hit.v }, { timeout: 5000 }).catch(() => {});
    return true;
  }

  // --- login (copied from the working transfer bot) -------------------------

  async isLoggedIn() {
    const marker = await this.firstExisting(sel.login.loggedInMarker, { timeout: 1500 });
    return Boolean(marker);
  }

  async login() {
    log.info('Logging in…');
    await this.page.goto(config.loginUrl, { waitUntil: 'domcontentloaded' });
    if (await this.isLoggedIn()) {
      log.info('Already authenticated.');
      return;
    }
    const emailLoc = await this.firstExisting(sel.login.email);
    const passLoc = await this.firstExisting(sel.login.password);
    if (!emailLoc || !passLoc) {
      await this.screenshot('login-form-not-found');
      throw new Error('Login form not found. Check TRAVELON_LOGIN_URL and sel.login.*');
    }
    await emailLoc.fill(config.email);
    await passLoc.fill(config.password);
    const submit = await this.firstExisting(sel.login.submit);
    if (submit) await submit.click();
    else await passLoc.press('Enter');
    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    await this.page.waitForTimeout(2000);
    if (!(await this.isLoggedIn())) {
      await this.screenshot('login-failed');
      throw new Error('Login appears to have failed (logged-in marker not found).');
    }
    log.info('Login OK.');
  }

  // --- requests page + filters ---------------------------------------------

  async openRequests() {
    log.info('Opening requests page…');
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    // The list + filter form are server-rendered (no client-side grid), so
    // wait for the form itself instead of a fixed pause.
    await this.page
      .waitForSelector(sel.requests.partnerSelect, { state: 'attached', timeout: 10000 })
      .catch(() => {});
    await this.page.waitForTimeout(300);
  }

  // Wait until a freshly loaded list page is ready to read. Rows are in the
  // server HTML (verified: no client-side grid), so this is only a short
  // safety settle after the document has been parsed.
  async waitForList() {
    await this.page
      .waitForSelector(sel.requests.resultRows, { state: 'attached', timeout: 5000 })
      .catch(() => {});
    await this.page.waitForTimeout(300);
  }

  // --- the orders journal: page or JSON (src/journal.js) ---------------------

  // Cookies of the browser session, no page involved.
  async journalJson(url) {
    const r = await this.context.request.get(url, { headers: { Accept: 'application/json' }, timeout: 90000 });
    return { status: r.status(), json: await r.json().catch(() => null) };
  }

  // Is the old list (its filter form) on the current page? Without it the account has the new journal.
  async hasListForm() {
    return (await this.page.locator(sel.requests.statusSelect).count().catch(() => 0)) > 0;
  }

  // The new journal is on: rows of the filter come from the JSON, scanRows() / goTo…Page() serve them page by page.
  async useJournal(filters, label, max = 1000) {
    if (!this.journalNoted) log.warn('[journal] no filter form on the list page (new journal version) — reading the journal JSON.');
    this.journalNoted = true;
    this.listRows = await readJournal((u) => this.journalJson(u), config.baseUrl, filters, { max });
    this.listPage = 1;
    log.info(`[journal] ${label}: ${this.listRows.length} row(s) from the JSON`);
  }

  // The old page is on: check its first page against the JSON, log one line. Never breaks the scan.
  async shadowJournal(filters, label, { keep, rows } = {}) {
    if (!config.journalShadow) return;
    try {
      const page = rows || (await this.scanRows());
      const json = await readJournal((u) => this.journalJson(u), config.baseUrl, filters, { max: LIST_PAGE + 15 });
      const r = compareRows(page, json, { keep });
      log[r.same ? 'info' : 'warn'](`[journal] ${label}: ${r.text}`);
    } catch (e) {
      log.warn(`[journal] ${label}: JSON not compared — ${e.message}`);
    }
  }

  // A page with the chat drawer. It is part of the site's layout; the list page is the usual one, the booking's own page
  // the reserve (in case the new journal comes without it).
  async openChatPage(id) {
    const ready = () =>
      this.page.evaluate(() => !!(window.EventBus && typeof window.EventBus.emit === 'function')).catch(() => false);
    if (/\/book\/bundle\/index/.test(this.page.url()) && (await ready())) return;
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1200);
    if (await ready()) return;
    log.warn(`${id}: no chat on the list page — opening it from the booking page.`);
    await this.page.goto(this.editUrl(id), { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1500);
  }

  // True when the current page is the requests list WITH its filter form.
  async hasFilterForm() {
    if (!/\/book\/bundle\/index/.test(this.page.url())) return false;
    return (await this.page.locator(sel.requests.partnerSelect).count().catch(() => 0)) > 0;
  }

  // The filter the server actually applied, read back from the re-rendered form.
  async readAppliedFilter() {
    return (
      (await this.page
        .evaluate(() => {
          const form =
            document.querySelector('form[action="/book/bundle/index"]') ||
            document.querySelector('form');
          const p = form && form.querySelector('select[name="filter[partner_id]"]');
          const st = form && form.querySelector('select[name="filter[status_ids][]"]');
          return {
            stale: Boolean(window.__aviaFilterMark),
            partner: p ? String(p.value || '') : null,
            statuses: st ? Array.from(st.options).filter((o) => o.selected).map((o) => o.value) : null,
          };
        })
        .catch(() => null)) || { stale: true, partner: null, statuses: null }
    );
  }

  // Suppliers + statuses of the new journal (no form on the page), read once.
  async formOptions() {
    if (!this.options) this.options = await journalOptions((u) => this.journalJson(u), config.baseUrl);
    return this.options;
  }

  async readPartnerOptions() {
    if (!(await this.hasListForm())) return (await this.formOptions()).suppliers;
    return await this.page
      .locator(`${sel.requests.partnerSelect} option`)
      .evaluateAll((os) =>
        os.map((o) => ({ value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() }))
      )
      .catch(() => []);
  }

  // Map configured supplier NAMES to partner IDs by matching dropdown labels.
  // Returns [{ name, id, label }]. Names with no match get id=null.
  async resolveSupplierIds(names) {
    if (config.supplierIdsOverride.length) {
      return names.map((name, i) => ({
        name,
        id: config.supplierIdsOverride[i] || null,
        label: '(override)',
      }));
    }
    const opts = await this.readPartnerOptions();
    return names.map((name) => {
      const hit = pickSupplierOption(name, opts);
      return { name, id: hit ? hit.value : null, label: hit ? hit.label : null };
    });
  }

  // filter[status_ids][] options -> [{ value, label }].
  async readStatusOptions() {
    if (!(await this.hasListForm())) return (await this.formOptions()).statuses;
    return (
      (await this.page
        .locator(`${sel.requests.statusSelect} option`)
        .evaluateAll((os) =>
          os.map((o) => ({ value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() }))
        )
        .catch(() => [])) || []
    );
  }

  // Status ids to scan = every status (or the allow-list) EXCEPT cancelled, so
  // Travelon never even returns cancelled bookings (see pickStatusIds).
  async resolveScanStatusIds({ allow = [], exclude = [], excludeIds = [] } = {}) {
    const opts = await this.readStatusOptions();
    const res = pickStatusIds(opts, { allow, exclude, excludeIds });
    for (const m of res.missing) log.warn(`Status label not found in dropdown: "${m}"`);
    return { ...res, total: opts.length };
  }

  // Apply the list filter for ONE supplier: set partner_id + status_ids, CLEAR
  // every date / order range field (booking date is filtered client-side), then
  // submit and wait for the filtered list (subsequent ?page=N GETs stay
  // filtered). The filter form is on every list page, so the list is NOT
  // reloaded first (that cost an extra ~2 MB page per supplier) — only when the
  // form is missing. The result is VERIFIED against the re-rendered form; on a
  // mismatch it retries once from a fresh page, then fails the supplier scan
  // (never scans a wrong or unfiltered list).
  async applySupplierFilter(partnerId, statusIds) {
    this.listRows = null;
    // Bookings of today / yesterday are wanted; the JSON gets a day of margin.
    const today = todayISOInTz(config.tz).split('-').reverse().join('.');
    const filters = { partner_id: partnerId, status_ids: statusIds, from_order: shiftDmy(today, -2), to_order: today };
    if (!(await this.hasFilterForm())) {
      await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
      await this.page.waitForTimeout(1200);
      if (!(await this.hasListForm())) {
        await this.useJournal(filters, `partner ${partnerId}`);
        return;
      }
    }
    await this.applySupplierFilterOnPage(partnerId, statusIds);
    const recent = [0, -1].map((n) => shiftDmy(today, n));
    await this.shadowJournal(filters, `partner ${partnerId}`, { keep: (r) => recent.includes(String(r.bookingDate).slice(0, 10)) });
  }

  async applySupplierFilterOnPage(partnerId, statusIds) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1 || !(await this.hasFilterForm())) {
        await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(1200);
      }
      await this.submitFilter(partnerId, statusIds);
      const applied = await this.readAppliedFilter();
      if (filterApplied(applied, partnerId, statusIds)) return;
      log.warn(
        `List filter not applied (attempt ${attempt}): partner ${applied.partner ?? '?'} vs ${partnerId}, ` +
          `statuses ${(applied.statuses || []).join(',') || '?'} vs ${statusIds.join(',')}.`
      );
    }
    throw new Error(`list filter for partner ${partnerId} was not applied`);
  }

  async submitFilter(partnerId, statusIds) {
    await Promise.all([
      this.page
        .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 })
        .catch(() => {}),
      this.page.evaluate(
        ({ partnerId, statusIds }) => {
          const form =
            document.querySelector('form[action="/book/bundle/index"]') ||
            document.querySelector('form');
          if (!form) return;
          const partner = form.querySelector('select[name="filter[partner_id]"]');
          if (partner && partnerId) partner.value = partnerId;
          const st = form.querySelector('select[name="filter[status_ids][]"]');
          if (st && statusIds && statusIds.length)
            Array.from(st.options).forEach((o) => (o.selected = statusIds.includes(o.value)));
          const mkt = form.querySelector('select[name="filter[market_state_ids][]"]');
          if (mkt) Array.from(mkt.options).forEach((o) => (o.selected = false));
          const sv = form.querySelector('[name="filter[search]"]');
          if (sv) sv.value = '';
          // Clear ALL date/order range fields so nothing is restricted by date
          // server-side (we keep only TODAY's booking date client-side).
          form.querySelectorAll('input').forEach((el) => {
            const n = el.getAttribute('name') || '';
            if (/\[(from|to)_/.test(n) || /date/i.test(n)) el.value = '';
          });
          // Mark THIS document: a page that still carries the mark after the
          // submit is the old one (navigation did not happen).
          window.__aviaFilterMark = 1;
          form.submit();
        },
        { partnerId, statusIds }
      ),
    ]);
    await this.waitForList();
  }

  // Read each result row: flat text, status label, and booking (request) date.
  // Status = text before the room-status marker ("Room status" in the EN UI,
  // "Статус кімнати" in the UK UI) — the innermost cell holding the marker.
  async scanRows() {
    if (this.listRows) {
      const rows = this.listRows.slice((this.listPage - 1) * LIST_PAGE, this.listPage * LIST_PAGE);
      return this.bundleIds.learn(rows.map((r) => ({ ...r, status: r.statusName })));
    }
    const rows = await this.page
      .locator(sel.requests.resultRows)
      .evaluateAll(
        (trs, markerSrc) => {
          const marker = new RegExp(markerSrc, 'i');
          return trs.map((tr) => {
            const norm = (x) => (x || '').replace(/\s+/g, ' ').trim();
            const text = norm(tr.innerText);
            const hits = Array.from(tr.querySelectorAll('td')).filter((td) => marker.test(td.innerText));
            const statusCell = hits.length ? hits[hits.length - 1] : null;
            const status = statusCell ? norm(statusCell.innerText.split(marker)[0]) : null;
            const cells = Array.from(tr.children);
            // "Date of request" (booking date) is column index 6 (direct cells).
            const bm = cells[6] ? norm(cells[6].innerText).match(/\d{2}\.\d{2}\.\d{4}/) : null;
            const bookingDate = bm ? bm[0] : '';
            const bid = tr.querySelector('input[name="bundle_ids[]"]');
            return { text, status, bookingDate, ...(bid ? { bundleId: bid.value } : {}) };
          });
        },
        ROW_STATUS_MARKER_RE.source
      )
      .catch(() => []);
    return this.bundleIds.learn(rows);
  }

  async goToPage(page) {
    if (this.listRows) {
      this.listPage = page;
      return;
    }
    await this.page
      .goto(`${config.requestsUrl}?page=${page}`, { waitUntil: 'domcontentloaded' })
      .catch(() => {});
    await this.waitForList();
  }

  // --- chat (copied from the working transfer bot) --------------------------

  rowLocatorById(id) {
    return this.page.locator(sel.requests.resultRows).filter({ hasText: id }).first();
  }

  async chatPanelVisible() {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 800 });
    return panel ? panel.isVisible().catch(() => false) : false;
  }

  async openChat(id) {
    await this.openChatPage(id);
    if (await this.chatPanelVisible()) {
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(400);
    }
    let opened = await this.page
      .evaluate((bundleId) => {
        if (window.EventBus && typeof window.EventBus.emit === 'function') {
          window.EventBus.emit('modal:chatbox:open', {
            locale: (window.I18n && window.I18n.locale) || 'uk',
            bundleId,
          });
          return true;
        }
        return false;
      }, Number(this.bundleIds.of(id)))
      .catch(() => false);

    if (!opened) {
      const row = this.rowLocatorById(id);
      const icon = row.locator(sel.requests.chatIconInRow).first();
      if ((await icon.count().catch(() => 0)) > 0) {
        await icon.click({ timeout: 4000 }).catch(() => {});
      }
    }

    // Wait for the drawer to show THIS booking's id, then for the composer.
    // The bare id is matched inside the drawer: the old English caption match
    // (/request\s*<id>/) stopped matching when the UI went Ukrainian
    // (27.08.2026). Returns whether the id was seen — another booking's drawer
    // must never be read as this one's history.
    const deadline = Date.now() + 8000;
    let shown = await this.chatShowsId(id);
    while (!shown && Date.now() < deadline) {
      await this.page.waitForTimeout(250);
      shown = await this.chatShowsId(id);
    }
    await this.firstExisting(sel.chat.textArea, { timeout: 4000 });
    await this.page.waitForTimeout(500);
    return shown;
  }

  // True when the chat drawer is visible and mentions booking `id`.
  async chatShowsId(id) {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 300 });
    if (!panel || !(await panel.isVisible().catch(() => false))) return false;
    const text = await panel.innerText().catch(() => '');
    return textHasId(text, id) || textHasId(text, this.bundleIds.of(id));
  }

  // THIS booking's chat history straight from the server: the JSON feed the
  // chat drawer itself loads (GET /book/bundle_notifies/chat-detail/<id> ->
  // { notifies: [{ message, ... }] }; read the same way by the accounting and
  // manager bots). Complete as soon as it arrives and tied to the id, so the
  // "already sent?" decision does not depend on how far the drawer rendered.
  // -> { ok, status, messages }; ok=false when it could not be read.
  async readChatFeed(id) {
    return await this.page
      .evaluate(async (bundleId) => {
        try {
          const r = await fetch(`/book/bundle_notifies/chat-detail/${bundleId}`, {
            headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
            credentials: 'include',
            signal: AbortSignal.timeout(10000),
          });
          if (!r.ok) return { ok: false, status: r.status, messages: [] };
          const j = await r.json();
          const arr = Array.isArray(j) ? j : j && Array.isArray(j.notifies) ? j.notifies : null;
          if (!arr) return { ok: false, status: r.status, error: 'no notifies[]', messages: [] };
          return { ok: true, status: r.status, messages: arr.map((x) => String((x && x.message) || '')) };
        } catch (e) {
          return { ok: false, status: 0, error: String(e), messages: [] };
        }
      }, Number(this.bundleIds.of(id)))
      .catch((e) => ({ ok: false, status: 0, error: String(e), messages: [] }));
  }

  async closeChat() {
    const close = await this.firstExisting(sel.chat.closeButton, { timeout: 1000 });
    if (close) await close.click({ timeout: 2000 }).catch(() => {});
    else await this.page.keyboard.press('Escape').catch(() => {});
    await this.page.waitForTimeout(400);
  }

  async readChatText() {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 1500 });
    if (panel) return (await panel.innerText().catch(() => '')) || '';
    return (await this.page.locator('body').innerText().catch(() => '')) || '';
  }

  async chatAlreadySent() {
    const text = await this.readChatText();
    return ALREADY_SENT_PATTERNS.some((re) => re.test(text));
  }

  // Poll the composer textarea until the site auto-fills it (or timeout).
  async waitForComposerText(area, timeout = 8000) {
    const deadline = Date.now() + timeout;
    let val = '';
    do {
      val = (await area.inputValue().catch(() => '')) || '';
      if (val && val.trim().length > 0) return val;
      await this.page.waitForTimeout(200);
    } while (Date.now() < deadline);
    return val;
  }

  // Core AVIA action: choose dept + subject, WAIT for the auto-filled text,
  // verify it contains `expectedContains`, then Send (unless dryRun). Never
  // overwrites the auto-filled text. Returns { verified, sent, filled }.
  // Booking EDIT page (needed to read Transport Net for the Pegasus profile).
  editUrl(id) {
    return `${config.baseUrl}/book/bundle/edit/${id}`;
  }

  async openEdit(id) {
    await this.page.goto(this.editUrl(id), { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(2000);
  }

  // "Prices by modules" table -> [{ label, gross_cost, operator_cost,
  // agency_cost, client_cost, ... }], one row per module, values in the bundle
  // currency. NB: Travelon's `gross_cost` is the NET column.
  async readModuleSums() {
    await this.page
      .waitForSelector('input[name="bundle_module_sum[][agency_cost]"]', { state: 'attached', timeout: 8000 })
      .catch(() => {});
    return (
      (await this.page
        .evaluate(() =>
          [...document.querySelectorAll('tr')]
            .filter((tr) => tr.querySelector('input[name^="bundle_module_sum"]'))
            .map((tr) => {
              const td = tr.querySelector('td');
              const row = { label: ((td && td.innerText) || '').replace(/\s+/g, ' ').trim() };
              tr.querySelectorAll('input[name^="bundle_module_sum"]').forEach((i) => {
                const k = (i.name.match(/\[([a-z_]+)\]$/) || [])[1];
                if (k) row[k] = (i.value || '').trim();
              });
              return row;
            })
        )
        .catch(() => [])) || []
    );
  }

  // Pegasus penalty amount: the Транспорт row's `field` (default agency_cost =
  // BRUTTO). Was transport[net_cost] (NETTO) until Oct 2026 — ops reported the
  // penalty must be brutto. Returns '' when not found (caller then won't send).
  async readTransportAmount(field = 'agency_cost') {
    return pickTransportAmount(await this.readModuleSums(), field);
  }

  async verifyAndSendAvia({
    bundleId,
    department,
    subject,
    subjectRe,
    expectedContains,
    audience,
    dryRun,
    transportNet,
  }) {
    const dept = await this.firstExisting(sel.chat.departmentSelect, { timeout: 6000 });
    const area = await this.firstExisting(sel.chat.textArea, { timeout: 3000 });
    if (!dept || !area) {
      await this.screenshot('avia-composer-not-found');
      throw new Error('Chat composer fields not found — verify sel.chat.* selectors.');
    }

    const deptOk = await this.selectOptionLoose(
      dept,
      department,
      new RegExp(escapeRe(department), 'i')
    );
    if (!deptOk) {
      await this.screenshot('avia-department-not-found');
      throw new Error(`Department option "${department}" not found in composer.`);
    }

    const subj = await this.firstExisting(sel.chat.subjectSelect, { timeout: 6000 });
    if (!subj) {
      await this.screenshot('avia-subject-select-missing');
      throw new Error('Subject <select> did not appear after choosing department.');
    }
    const subjOk = await this.selectOptionLoose(subj, subject, subjectRe);
    if (!subjOk) {
      await this.screenshot('avia-subject-not-found');
      throw new Error(`Subject option "${subject}" not found in composer.`);
    }

    const filled = await this.waitForComposerText(area, 8000);
    const verified = Boolean(filled && filled.includes(expectedContains));
    if (!verified) {
      await this.screenshot('avia-autofill-mismatch');
      log.warn(`Auto-fill did not match expected phrase. Got: "${(filled || '').slice(0, 120)}…"`);
      return { verified: false, sent: false, filled };
    }

    if (dryRun) return { verified: true, sent: false, filled };

    // Pegasus profile: replace the single " _ " placeholder ("штраф в розмірі _
    // євро") with the booking's Transport Net amount, using a decimal comma
    // (810.43 -> 810,43). Other profiles leave the text untouched.
    const { message, replaced: amtReplaced } = applyTransportNet(filled, transportNet);
    if (transportNet) {
      if (amtReplaced) log.info(`[avia] ${bundleId}: inserted transport brutto into Pegasus message.`);
      else log.warn(`[avia] ${bundleId}: ' _ ' placeholder not found; sending without amount.`);
    }

    // The UI Send button does NOT fire under browser automation (every click
    // method posts nothing), so transmit the exact request the working UI makes:
    //   POST /book/bundle_notifies/create  (multipart/form-data)
    // Fields captured from a real send: bundle_id, message, for_admin,
    // type=<subject option id>, departament_id=<dept option id>, provider_id=0,
    // remote_order=undefined, reply_to_id=undefined.
    const deptId = (await dept.evaluate((el) => el.value).catch(() => '')) || '';
    const typeId = (await subj.evaluate((el) => el.value).catch(() => '')) || '';
    if (!deptId || !typeId) {
      await this.screenshot('avia-missing-ids');
      log.warn(`[avia] ${bundleId}: missing dept/subject id (dept=${deptId} type=${typeId}); not sending.`);
      return { verified: true, sent: false, filled };
    }
    const res = await this.page
      .evaluate(
        async ({ bundleId, message, forAdmin, deptId, typeId }) => {
          try {
            const fd = new FormData();
            fd.append('bundle_id', String(bundleId));
            fd.append('message', message);
            fd.append('for_admin', forAdmin ? 'true' : 'false');
            fd.append('type', String(typeId));
            fd.append('departament_id', String(deptId));
            fd.append('provider_id', '0');
            fd.append('remote_order', 'undefined');
            fd.append('reply_to_id', 'undefined');
            const tok = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
            const r = await fetch('/book/bundle_notifies/create', {
              method: 'POST',
              body: fd,
              credentials: 'include',
              headers: tok ? { 'X-CSRF-Token': tok } : {},
            });
            let txt = '';
            try { txt = (await r.text()).slice(0, 100); } catch (_) {}
            return { ok: r.ok, status: r.status, txt };
          } catch (e) {
            return { ok: false, status: 0, error: String(e) };
          }
        },
        { bundleId: this.bundleIds.of(bundleId), message, forAdmin: audience === 'administrators', deptId, typeId }
      )
      .catch((e) => ({ ok: false, status: 0, error: String(e) }));
    const sent = Boolean(res && res.ok && res.status >= 200 && res.status < 300);
    log.info(
      `[avia] POST create -> status=${res && res.status} ok=${res && res.ok}` +
        `${res && res.error ? ' err=' + res.error : ''} (bundle=${bundleId} dept=${deptId} type=${typeId})`
    );
    if (!sent) await this.screenshot('avia-direct-send-failed');
    return { verified: true, sent, filled };
  }
}
