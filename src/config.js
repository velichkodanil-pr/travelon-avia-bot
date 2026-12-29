// Central configuration for the AVIA bot: reads environment variables (with
// sensible defaults) and keeps ALL CSS/text selectors in one place. The login
// and chat-composer selectors are copied verbatim from the proven
// travelon-transfer-bot, so they are known to work against the live DOM.
import 'dotenv/config';

const bool = (v, def = false) =>
  v === undefined ? def : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());

const num = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

const list = (v, def = []) =>
  v === undefined || v === ''
    ? def
    : String(v)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

export const config = {
  // --- credentials & urls ---
  email: process.env.TRAVELON_EMAIL || '',
  password: process.env.TRAVELON_PASSWORD || '',
  baseUrl: (process.env.TRAVELON_BASE_URL || 'https://travelon.to').replace(/\/$/, ''),
  loginUrl: process.env.TRAVELON_LOGIN_URL || 'https://travelon.to/admin/users/sign_in',
  requestsUrl: process.env.TRAVELON_REQUESTS_URL || 'https://travelon.to/book/bundle/index',
  // The orders journal has an old and a new version (a setting of the account). The bot reads the old page while it is
  // there and the journal JSON when it is not; `true` = compare the two on the old one, a log line per filter.
  journalShadow: bool(process.env.JOURNAL_SHADOW, true),

  // --- behaviour ---
  dryRun: bool(process.env.DRY_RUN, true),
  // Every 5 minutes by default (per spec). Uses CRON_TZ below.
  checkCron: process.env.CHECK_CRON || '*/5 * * * *',
  runOnce: bool(process.env.RUN_ONCE, false),
  // A (re)start does NOT run a cycle by default: the next cron tick does, so a
  // deploy or crash-restart never starts an extra cycle off-schedule.
  // RUN_ON_STARTUP=true restores the old behaviour.
  runOnStartup: bool(process.env.RUN_ON_STARTUP, false),
  // Graceful stop: on SIGTERM the request in progress is finished, the rest
  // waits for the next cycle; after this many seconds we exit regardless. Keep
  // it below the Railway draining time (RAILWAY_DEPLOYMENT_DRAINING_SECONDS).
  stopGraceMs: num(process.env.STOP_GRACE_SEC, 100) * 1000,
  tz: process.env.CRON_TZ || 'Europe/Kyiv',
  maxSendsPerRun: num(process.env.MAX_SENDS_PER_RUN, 25),
  // How many list pages to page through per supplier when scanning (today's and
  // yesterday's requests are at the top, so a few pages is plenty).
  maxListPages: num(process.env.AVIA_MAX_LIST_PAGES, 5),

  // --- matching: suppliers -------------------------------------------------
  // Suppliers are matched to the "Постачальник" (filter[partner_id]) dropdown
  // BY NAME at runtime, so no hard-coded partner IDs are needed. You can
  // override the names via AVIA_SUPPLIERS, or pin exact partner IDs via
  // AVIA_SUPPLIER_IDS (comma-separated, same order) if matching ever fails.
  supplierNames: list(process.env.AVIA_SUPPLIERS, [
    'DRCT',
    'DRCT Euro Ryanair',
    'Tickets.ua',
    'Fly One Avia',
    'Skyup',
    'JETIT',
    'JETIT UAH',
  ]),
  supplierIdsOverride: list(process.env.AVIA_SUPPLIER_IDS, []),

  // Hotel names that must NEVER get the regular-flight message. Matched
  // case-insensitively and word-bounded against the request row (which carries
  // the hotel name), so "ON TRIP" does NOT match "ON TRIPLE ROOM".
  hotelExcludes: list(process.env.AVIA_HOTEL_EXCLUDES, ['Work&Travelon', 'ON TRIP']),

  // --- matching: statuses --------------------------------------------------
  // Status labels exactly as they appear in the Status filter / row text.
  // Optional status ALLOW-list. Empty (default) = process EVERY status except
  // those in excludeStatuses (user wants "any status except Canceled").
  targetStatuses: list(process.env.AVIA_STATUSES, []),
  // Statuses to skip, matched as a case-insensitive SUBSTRING of the row status.
  // EN UI label is "Canceled" (one L), UK UI "Анульовано". Cancelled-like labels
  // in any UI language are ALWAYS skipped anyway (CANCEL_STATUS_RE, travelon.js).
  excludeStatuses: list(process.env.AVIA_EXCLUDE_STATUSES, ['Canceled', 'Cancelled']),
  // Status-filter option VALUES that are never requested (server-side list
  // filter): 5 = "Анульовано"/Canceled on travelon.to. The list is requested with
  // every OTHER status selected, so cancelled bookings never reach the bot.
  excludeStatusIds: list(process.env.AVIA_EXCLUDE_STATUS_IDS, ['5']),
  // Safety watchdog timeouts (ms). cycleTimeoutMs: a whole cycle exceeding this
  // makes the process exit so Railway relaunches with a fresh browser (a hung
  // page can never freeze the bot forever). supplierScanTimeoutMs: one supplier
  // scan exceeding this is skipped so the rest of the cycle still runs.
  cycleTimeoutMs: Number(process.env.CYCLE_TIMEOUT_MS) || 8 * 60 * 1000,
  supplierScanTimeoutMs: Number(process.env.SUPPLIER_SCAN_TIMEOUT_MS) || 2 * 60 * 1000,
  // Auto-heal a resource-exhausted container: after this many consecutive cycles
  // that fail because Chromium can't launch, exit so Railway relaunches fresh.
  browserFailRestartThreshold: num(process.env.BROWSER_FAIL_RESTART_THRESHOLD, 2),
  // Proactively restart after this uptime to preempt the multi-day Chromium/
  // thread leak that eventually breaks browser launch (0 = disable).
  maxUptimeMs: num(process.env.MAX_UPTIME_MS, 18 * 60 * 60 * 1000),

  // --- matching: booking date ----------------------------------------------
  // 'today'          -> requests whose booking (request) date is today OR
  //                     yesterday (a late-evening booking made after the last
  //                     cycle of the day is still picked up the next day).
  // 'today_or_later' -> yesterday and later (rarely needed).
  bookingDateMode: (process.env.AVIA_BOOKING_DATE || 'today').toLowerCase(),

  // Before deciding "not sent yet", read THIS booking's chat history from the
  // server feed (GET /book/bundle_notifies/chat-detail/<id>, the JSON the chat
  // drawer itself loads). false = decide on the chat drawer only.
  chatFeed: bool(process.env.AVIA_CHAT_FEED, true),

  // --- the messages --------------------------------------------------------
  // Department is shared. Each supplier uses one of two message PROFILES:
  //   regular -> subject "Бронювання на регулярному рейсі (ТІКЕТСИ\ДРСТ\СКАЙ АП)"
  //   pegasus -> subject "Бронювання авіаквитків Pegasus" (JETIT): the single
  //              " _ " in the auto-filled text is replaced with the booking's
  //              transport BRUTTO amount (Prices by modules, Agency column).
  message: {
    audience: (process.env.AVIA_AUDIENCE || 'everyone').toLowerCase(),
    regular: {
      department: process.env.AVIA_DEPARTMENT || 'Авіа',
      subject:
        process.env.AVIA_SUBJECT ||
        'Бронювання на регулярному рейсі (ТІКЕТСИ\\ДРСТ\\СКАЙ АП)',
      // \S (not \w) so it matches Cyrillic; must uniquely hit the regular subject.
      subjectRe: new RegExp(
        process.env.AVIA_SUBJECT_RE || 'Бронювання\\s+на\\s+регулярному\\s+рейс',
        'i'
      ),
      expectedContains:
        process.env.AVIA_EXPECTED_CONTAINS || 'заброньований на регулярн',
      fillTransportNet: false,
    },
    pegasus: {
      department: process.env.AVIA_PEGASUS_DEPARTMENT || 'Бронювання',
      subject: process.env.AVIA_PEGASUS_SUBJECT || 'Бронювання авіаквитків Pegasus',
      subjectRe: new RegExp(
        process.env.AVIA_PEGASUS_SUBJECT_RE || 'Бронювання\\s+авіаквитків\\s+Pegasus',
        'i'
      ),
      expectedContains:
        process.env.AVIA_PEGASUS_EXPECTED_CONTAINS || 'заброньований на регулярн',
      fillTransportNet: true,
      // Which "Prices by modules" column of the Транспорт row is the penalty:
      // agency_cost = БРУТТО (sums to "Сума брутто") — default since Oct 2026;
      // gross_cost = НЕТТО (Travelon's Net column); operator_cost; client_cost.
      amountField: process.env.AVIA_PEGASUS_AMOUNT_FIELD || 'agency_cost',
    },
  },

  // Supplier NAMES that use the "pegasus" profile (subject 84 + Transport Net
  // amount inserted). Every other supplier uses "regular".
  pegasusSuppliers: list(process.env.AVIA_PEGASUS_SUPPLIERS, ['JETIT', 'JETIT UAH']),

  // --- browser ---
  headless: bool(process.env.HEADLESS, true),
  slowMo: num(process.env.SLOWMO_MS, 0),
  navTimeout: num(process.env.NAV_TIMEOUT_MS, 45000),

  // --- data / debug ---
  dataDir: process.env.DATA_DIR || './data',
  screenshotOnError: bool(process.env.SCREENSHOT_ON_ERROR, true),

  // --- telegram (optional) ---
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  },

  // --- google sheets report (separate spreadsheet for AVIA) ---
  report: {
    enabled: bool(process.env.REPORT_ENABLED, false),
    spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '',
    sheetName: process.env.GOOGLE_SHEETS_TAB || 'Avia',
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
  },

  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
};

// Phrases that mean "the AVIA regular-flight message was ALREADY sent" — used to
// scan the chat history so we never send twice (primary duplicate guard). These
// use \S (not \w) so they match Cyrillic word endings.
export const ALREADY_SENT_PATTERNS = [
  /заброньован\S*\s+на\s+регулярн\S*\s+рейс/i,
  /тур\s+заброньован\S*\s+на\s+регулярн\S*\s+рейс/i,
  /Інформуємо,?\s*що\s+ваш\s+тур\s+заброньован/i,
];

// ----------------------------------------------------------------------------
// SELECTORS — login + chat copied from the working transfer bot. Tune against
// the live DOM with: npm run codegen.
// ----------------------------------------------------------------------------
export const sel = {
  login: {
    email: [
      'input[type="email"]',
      'input[name*="email" i]',
      'input[name*="login" i]',
      'input[name*="user" i]',
      '#loginform-username',
    ],
    password: ['input[type="password"]', 'input[name*="pass" i]', '#loginform-password'],
    submit: [
      'button[type="submit"]',
      'input[type="submit"]',
      'button:has-text("Login")',
      'button:has-text("Увійти")',
      'button:has-text("Вход")',
    ],
    loggedInMarker: ['text=REQUESTS', 'text=Partners and users', 'text=Транспортал'],
  },

  requests: {
    resultRows: 'table tbody tr, .grid-view tbody tr, .items tbody tr',
    chatIconInRow: 'a[onclick*="chatbox:open"]',
    partnerSelect: 'select[name="filter[partner_id]"]',
    statusSelect: 'select[name="filter[status_ids][]"]',
  },

  chat: {
    panel: [
      'div.fixed.top-0.right-0:has(textarea)',
      '.tailwind-scope:has(textarea[placeholder*="Compose" i])',
      '.fixed.right-0.shadow-2xl',
    ],
    messages: '.message, .chat-message, [class*="message" i]',
    departmentSelect: [
      'div.flex.flex-col:has(> label:has-text("Department")) select',
      'div.fixed.top-0.right-0 select >> nth=0',
    ],
    subjectSelect: [
      'div.flex.flex-col:has(> label:has-text("Message subject")) select',
      'div.fixed.top-0.right-0 select >> nth=1',
    ],
    textArea: ['textarea[placeholder*="Compose" i]', 'div.fixed.top-0.right-0 textarea'],
    toEveryoneButton: [
      'button:has-text("To everyone")',
      ':is(button,label):has-text("To everyone")',
    ],
    toAdministratorsButton: ['button:has-text("Send to administrators")'],
    sendButton: ['button:text-is("Send")', 'button:has-text("Send")'],
    closeButton: [
      'div.fixed.top-0.right-0 button[aria-label*="close" i]',
      'button[aria-label*="close" i]',
    ],
  },
};

export function validateConfig() {
  const problems = [];
  if (!config.email) problems.push('TRAVELON_EMAIL is not set');
  if (!config.password) problems.push('TRAVELON_PASSWORD is not set');
  if (!config.supplierNames.length) problems.push('AVIA_SUPPLIERS is empty');
  if (!config.message.regular.department) problems.push('AVIA_DEPARTMENT is empty');
  if (!config.message.pegasus.department) problems.push('AVIA_PEGASUS_DEPARTMENT is empty');
  if (!config.message.regular.subject) problems.push('AVIA_SUBJECT (regular) is empty');
  if (!config.message.pegasus.subject) problems.push('AVIA_PEGASUS_SUBJECT is empty');
  return problems;
}
