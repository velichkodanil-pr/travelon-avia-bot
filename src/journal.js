// The orders journal of travelon.to as JSON (29.12.2026). Same file in the avia, transfer and accounting bots.
//
// The journal has two versions and the switch is a setting of the ACCOUNT («New Version» / «Switch to the old version»).
// With the new one /book/bundle/index is an empty shell without the filter form and the table, so a bot that reads the
// page would see «0 bookings». GET /book/bundle/index_data answers the same filters with either version.
//
// While the old form is on the page the bots keep reading the page, and compare its first page with the JSON (one
// «[journal]» line per filter in the log). No form -> they read the JSON.
//
//  - `reservation` is the booking NUMBER (what the list shows, what the bots key their journals by); `id` is the internal
//    id the CHAT lives under. They differ in ~1 % of bookings (number 76614 = id 76654), and a chat opened by the number
//    is an empty stub nobody reads.
//  - A date range with one end is ignored by the server (the whole history comes back): always both ends — see range().
//  - per_page is saved in the account's settings: never sent.
//  - Child bookings are nested in `children`; the old page lists them as rows of their own.

export const LIST_PAGE = 50; // rows per page of the old list — the bots' page caps are counted in it

const pad = (n) => String(n).padStart(2, '0');

// "2026-12-29T18:12:48.953+02:00" -> "29.12.2026 18:12:48" (the site already gives Kyiv time); "2027-06-07" -> "07.06.2027"
export function siteDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}:\d{2}))?/);
  return m ? `${m[3]}.${m[2]}.${m[1]}${m[4] ? ` ${m[4]}` : ''}` : '';
}

// DD.MM.YYYY shifted by days.
export function shiftDmy(dmy, days) {
  const m = String(dmy || '').match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!m) return '';
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1] + days));
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

// Both ends of a date range: { from_entry: '27.12.2026' } -> + to_entry two years later.
export function range(filters) {
  const out = { ...filters };
  for (const k of ['entry', 'exit', 'order']) {
    if (out[`from_${k}`] && !out[`to_${k}`]) out[`to_${k}`] = shiftDmy(out[`from_${k}`], 730);
    if (out[`to_${k}`] && !out[`from_${k}`]) out[`from_${k}`] = '01.01.2020';
  }
  return out;
}

export function journalQuery(filters, page = 1) {
  const q = new URLSearchParams([['columns[]', 'id'], ['columns[]', 'providers'], ['page', String(page)]]);
  for (const [k, v] of Object.entries(range(filters))) {
    if (Array.isArray(v)) v.forEach((x) => q.append(`filter[${k}][]`, String(x)));
    else if (v !== '' && v !== undefined && v !== null) q.append(`filter[${k}]`, String(v));
  }
  return q.toString();
}

// A booking of the JSON -> the row scanRows() reads from the page. The status is left empty on purpose: the page has not
// shown it since 28.08.2026 and the bots rely on the server-side status filter; `statusName` is there for who needs it.
export function orderRow(o) {
  const mods = o.providers || [];
  const transfer = mods.filter((m) => m.module_key === 'transfer').map((m) => `Transfer: ${m.provider || ''}`).join(' ');
  const line = (m) => `${m.module_label || m.module_key}: ${m.provider || ''} - ${m.order || ''}`;
  const name = (m) => ({ insurance: 'Insurance', transfer: 'Transfer', transport: 'Transport', hotel: 'Hotel' })[m.module_key];
  const created = siteDate(o.created_at);
  return {
    // The number and the creation date go first: the parsers take the first 5 digits and the first date of the text.
    text: [o.reservation, created, o.state_name, o.resort_name, o.hotel_name, o.company_name,
      ...mods.map((m) => line({ ...m, module_label: name(m) || m.module_label }))].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
    bundleId: String(o.id),
    status: '',
    statusName: o.status_name || '',
    bookingDate: created,
    checkin: siteDate(o.from_date),
    departure: (String(o.transport_depart_line || '').match(/\d{2}\.\d{2}\.\d{4}/) || [''])[0],
    transfer,
    country: [o.state_name, o.resort_name].filter(Boolean).join(' '),
    agent: String(o.company_name || '').replace(/\s+/g, ' ').trim(),
    payInfo: Number.isFinite(Number(o.agency_amount))
      ? `${Number(o.agency_amount).toFixed(2)} ${Number(o.agency_paid || 0).toFixed(2)} (${Number(o.agency_paid_pct || 0).toFixed(1)}%)`
      : '',
  };
}

// getJson(url) -> { status, json }. -> rows (children right after their parent), at most ~max.
export async function readJournal(getJson, baseUrl, filters, { max = 1000, concurrency = 3 } = {}) {
  const url = (p) => `${baseUrl}/book/bundle/index_data?${journalQuery(filters, p)}`;
  const page = async (p) => {
    const { status, json } = await getJson(url(p));
    if (status !== 200 || !json || !Array.isArray(json.data)) throw new Error(`journal JSON: page ${p} HTTP ${status}`);
    for (const o of json.data)
      if (!o || !o.id || !o.reservation || !Array.isArray(o.providers)) throw new Error('journal JSON: a row without id / number / providers');
    return json;
  };
  const first = await page(1);
  if (Number(first.total) && !first.data.length) throw new Error(`journal JSON: ${first.total} bookings, none listed`);
  const per = first.data.length || 1;
  const pages = Math.min(Number(first.total_pages) || 1, Math.ceil(max / per));
  const got = { 1: first.data };
  const queue = Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const p = queue.shift();
        got[p] = (await page(p)).data;
      }
    })
  );
  const seen = new Set();
  const rows = [];
  for (let p = 1; p <= pages; p += 1)
    for (const parent of got[p] || [])
      for (const o of [parent, ...(parent.children || [])]) {
        if (!o || !o.id || seen.has(o.id)) continue;
        seen.add(o.id);
        rows.push(orderRow(o));
      }
  return rows;
}

// Suppliers and statuses of the filter form: { suppliers: [{ value, label }], statuses: [{ value, label }] }.
export async function journalOptions(getJson, baseUrl) {
  const { status, json } = await getJson(`${baseUrl}/book/bundle/filter_options`);
  const opts = (a) => (Array.isArray(a) ? a : []).map((o) => ({ value: String(o.value ?? ''), label: String(o.label ?? '').replace(/\s+/g, ' ').trim() }));
  const out = { suppliers: opts(json && json.suppliers), statuses: opts(json && json.statuses) };
  if (status !== 200 || !out.statuses.length) throw new Error(`journal JSON: filter options HTTP ${status}`);
  return out;
}

const numberOf = (r) => (String((r && r.text) || '').match(/\b(\d{5})\b/) || [])[1] || '';
const day = (s) => (String(s || '').match(/\d{2}\.\d{2}\.\d{4}/) || [''])[0];

// The first page of the old list against the JSON -> one log line. `keep` limits both sides (e.g. to recent bookings).
export function compareRows(pageRows, jsonRows, { keep = () => true } = {}) {
  const a = new Map(pageRows.filter((r) => numberOf(r) && keep(r)).map((r) => [numberOf(r), r]));
  const b = new Map(jsonRows.filter((r) => numberOf(r) && keep(r)).map((r) => [numberOf(r), r]));
  const missing = [...a.keys()].filter((id) => !b.has(id));
  const last = Math.min(...[...a.keys()].map(Number));
  // The JSON was read deeper than one page: only what the page should have shown too.
  const extra = [...b.keys()].filter((id) => !a.has(id) && Number(id) > last);
  const fields = { bookingDate: day, checkin: day, departure: day, bundleId: String, transfer: (v) => String(Boolean(String(v || '').trim())) };
  const diff = [];
  for (const [id, r] of a) {
    const j = b.get(id);
    if (!j) continue;
    for (const [k, f] of Object.entries(fields)) {
      if (r[k] === undefined || r[k] === null || j[k] === undefined) continue;
      if (f(r[k]) !== f(j[k])) diff.push(`${id}.${k}: ${f(r[k]) || '—'}≠${f(j[k]) || '—'}`);
    }
  }
  const same = !missing.length && !extra.length && !diff.length;
  return {
    same,
    text: same
      ? `page ${a.size} = JSON ${b.size >= a.size ? a.size : b.size}`
      : `page ${a.size}, JSON ${b.size}; only page: ${missing.slice(0, 8).join(', ') || '—'}; only JSON: ${extra.slice(0, 8).join(', ') || '—'}; ` +
        `fields: ${diff.slice(0, 8).join(', ') || '—'}`,
  };
}

// Booking number -> internal id (the chat's id), filled from every list row read. Unknown number -> itself.
export class BundleIds {
  constructor() {
    this.map = new Map();
  }

  learn(rows) {
    for (const r of rows || []) {
      const n = numberOf(r);
      if (n && /^\d+$/.test(String(r.bundleId || ''))) this.map.set(n, String(r.bundleId));
    }
    return rows;
  }

  of(number) {
    return this.map.get(String(number)) || String(number);
  }
}
