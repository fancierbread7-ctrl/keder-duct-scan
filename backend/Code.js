/**
 * Keder Duct Scan  -  Apps Script backend
 *
 * Same framework as the Enviro-USA/GEI Production Scan app: a web app that
 * runs as the deployer and writes straight into a Google Form's response sheet
 * ("Form Responses 1"), under a script lock, with every rule enforced here on
 * the server rather than only on the phone.
 *
 * What is different: the phone page is NOT served from here. Apps Script puts
 * its pages in a sandbox iframe whose allow= list has no "camera", so
 * getUserMedia can never open the camera from an HtmlService page. The
 * scanner is a small static PWA (../web) that calls this script as a JSON API:
 *
 *   GET  /exec?code=DCT-1234&size=6"&t=<ms>&v=7  -> START, FINISH, hold or dup (see submitScan)
 *   GET  /exec?codes=2                      -> state of every sticker + sizes + hold (v7 phones)
 *   GET  /exec?codes=1                      -> finished stickers only (v6 phones)
 *   POST /exec   body {"code":"DCT-1234"}   -> same as ?code= (kept for old copies of the page)
 *
 * The phone records with GET, not POST: Apps Script answers every call with a
 * 302 to script.googleusercontent.com, and home-screen web apps (iOS standalone
 * above all) were dropping the POST-then-redirect while the same page in a
 * browser tab was fine. A GET redirect is the plain case every browser handles.
 *
 * THE LABELS (Abraham, 2026-09-29): 3"x1" Zebra stickers, Code 128 or QR,
 * printed as ALIAS-NUMBER, e.g. DCT-1. The alias is a 3-letter code for the
 * finisher; the number after the dash grows, so the barcode length varies.
 * One sticker = one duct. The labels did not change for START/FINISH.
 *
 * START / FINISH (John via Abraham; Evan's reply 2026-12-01): the finisher
 * scans the sticker when she takes it off her stack (START - the phone asks
 * the duct size once, full screen) and again when the duct is ready to come
 * off (FINISH - just a scan, the size is carried over). A second scan within
 * HOLD_SEC of the START is ignored so a double scan can't close a duct. Any
 * scan after the FINISH is a duplicate.
 *
 * The response sheet is append-only: a START row, later a FINISH row, with
 * Event in column E and Size in F. Rows written before 2026-12-01 have no
 * Event: they were single completion scans and count as finished ducts.
 * Nothing already in the sheet is ever rewritten.
 */

const FORM_TITLE = 'Duct Finishing Scans';
const RESPONSES_TAB = 'Form Responses 1';

// Abraham's aliases for the finishers, 2026-09-29. A new finisher is one more
// entry here (then push + redeploy).
const FINISHERS = ['DCT', 'PLM', 'CTR', 'STR'];

// Response sheet columns: A-D in the order the form's questions create them,
// E-F added 2026-12-01 for START/FINISH and the duct size.
const COL = { at: 1, finisher: 2, item: 3, code: 4, event: 5, size: 6 };
const WIDTH = 6;

// A second scan this soon after the START is a double scan, not a finish.
const HOLD_SEC = 30;

// The phone's size buttons: diameter x length, ordered by how many the FX100
// made Jul-Dec 2026 (FX100 production log) + Abraham's 7/8/2026 product list
// (18"x25', dog tunnels). Pitch is left off - it doesn't change the finishing.
// Phones fetch this list, so changing it is a backend push + redeploy only.
const SIZES = ['20" x 25\'', '20" x 5\'', '12" x 25\'', '12" x 8\'', '24" x 4\'', '24" x 10\'', '18" x 25\'', '16" x 25\'', 'Dog tunnel', 'Other'];

// A phone's own scan time is used (offline scans are sent late) when it is no
// older than this and not in the future; otherwise the server's clock.
const MAX_BACKDATE_MS = 48 * 3600 * 1000;
const MAX_AHEAD_MS = 2 * 60 * 1000;

/* ===================== one-time setup ===================== */

/**
 * Run once from the editor (Run > setup). Creates the Google Form and its
 * linked response spreadsheet, and remembers both IDs. Safe to run again: if
 * they already exist it only prints where they are.
 */
function setup() {
  const ids = _ensure();
  const form = FormApp.openById(ids.form);
  const ss = SpreadsheetApp.openById(ids.sheet);
  Logger.log('Form:   ' + form.getEditUrl());
  Logger.log('Sheet:  ' + ss.getUrl());
  return { form: form.getEditUrl(), sheet: ss.getUrl() };
}

function _ensure() {
  const props = PropertiesService.getScriptProperties();
  let formId = props.getProperty('FORM_ID');
  let sheetId = props.getProperty('SHEET_ID');
  if (formId && sheetId) return { form: formId, sheet: sheetId };

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    formId = props.getProperty('FORM_ID');
    sheetId = props.getProperty('SHEET_ID');
    if (formId && sheetId) return { form: formId, sheet: sheetId };

    const form = FormApp.create(FORM_TITLE)
      .setDescription('One row per duct sticker. Filled by the Duct Scan app; ' +
                      'the form also works by hand if the app is down.');
    form.addListItem().setTitle('Finisher').setChoiceValues(FINISHERS).setRequired(true);
    form.addTextItem().setTitle('Item #').setRequired(true);
    form.addTextItem().setTitle('Barcode').setRequired(true);

    const ss = SpreadsheetApp.create(FORM_TITLE + ' (Responses)');
    form.setDestination(FormApp.DestinationType.SPREADSHEET, ss.getId());
    SpreadsheetApp.flush();
    // the linked tab appears asynchronously; drop the blank Sheet1 once it has
    for (let i = 0; i < 10 && !ss.getSheetByName(RESPONSES_TAB); i++) Utilities.sleep(500);
    const blank = ss.getSheetByName('Sheet1');
    if (blank && ss.getSheets().length > 1) ss.deleteSheet(blank);

    props.setProperties({ FORM_ID: form.getId(), SHEET_ID: ss.getId() });
    return { form: form.getId(), sheet: ss.getId() };
  } finally {
    lock.releaseLock();
  }
}

function _sheet() {
  return SpreadsheetApp.openById(_ensure().sheet).getSheetByName(RESPONSES_TAB);
}

/* ===================== the API ===================== */

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.code) return _json(submitScan(p.code, p.size, p.t, p.v));
  if (p.codes === '2') return _json({ ok: true, hold: HOLD_SEC, sizes: SIZES, codes: _states() });
  if (p.codes) return _json({ ok: true, codes: _doneCodes() });
  return _json({ ok: true, app: 'keder-duct-scan', finishers: FINISHERS, sizes: SIZES, hold: HOLD_SEC });
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) {}
  return _json(submitScan(body.code, body.size, body.t, body.v));
}

function _json(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * "DCT-1234" -> {finisher:'DCT', item:'1234', code:'DCT-1234'}; null if the
 * scan is not one of our stickers. Leading zeros are dropped so DCT-01 and
 * DCT-1 are the same duct and cannot both get in.
 */
function parseCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/\s+/g, '');
  const m = /^([A-Z]{3})-?0*(\d+)$/.exec(s);
  if (!m) return null;
  return { finisher: m[1], item: m[2], code: m[1] + '-' + m[2] };
}

/** The phone's scan time if it is believable, else the server's clock. */
function _when(t, now) {
  const n = Number(t);
  if (!t || !isFinite(n)) return now;
  if (n > now.getTime() + MAX_AHEAD_MS || n < now.getTime() - MAX_BACKDATE_MS) return now;
  return new Date(n);
}

function _cleanSize(s) {
  const v = String(s || '').trim();
  return SIZES.indexOf(v) >= 0 ? v : '';
}

/**
 * One scan of a sticker:
 *   never seen               -> START (v7 phones must send a size)
 *   START under HOLD_SEC ago -> held, nothing written
 *   START                    -> FINISH, size carried over from the START
 *   FINISH or pre-v7 row     -> duplicate, nothing written
 * dup:true always means "nothing was written", so v6 phones still show red.
 */
function submitScan(raw, size, t, v) {
  const p = parseCode(raw);
  if (!p) return { ok: false, error: 'Not a duct label: ' + String(raw || '').slice(0, 40) };
  if (FINISHERS.indexOf(p.finisher) < 0) {
    return { ok: false, error: 'Unknown finisher ' + p.finisher + ' (' + p.code + ')' };
  }
  const base = { ok: true, finisher: p.finisher, item: p.item, code: p.code };
  const sz = _cleanSize(size);

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _sheet();
    _headers(sh);
    const now = new Date();
    const when = _when(t, now);
    const prior = _rowsFor(sh, p.code);

    const done = prior.filter(function (r) { return r.event !== 'START'; })[0];
    if (done) {
      return Object.assign(base, { dup: true, event: 'FINISH', at: _fmt(done.at), size: done.size });
    }

    const st = prior[0];   // only START rows are left, if any
    if (!st) {
      // a v7 phone always sends a size; an old copy of the page can't, and its
      // scan is still recorded (size blank) rather than lost
      if (!sz && Number(v) >= 7) return Object.assign(base, { needSize: true, sizes: SIZES });
      sh.appendRow([when, p.finisher, p.item, p.code, 'START', sz]);
      SpreadsheetApp.flush();
      return Object.assign(base, { dup: false, event: 'START', at: _fmt(when), size: sz,
                                   t: when.getTime() });
    }

    const secs = (when.getTime() - st.at.getTime()) / 1000;
    if (secs < HOLD_SEC) {
      return Object.assign(base, { dup: true, held: true, event: 'START', at: _fmt(st.at),
                                   size: st.size, t: st.at.getTime() });
    }
    sh.appendRow([when, p.finisher, p.item, p.code, 'FINISH', st.size]);
    SpreadsheetApp.flush();
    return Object.assign(base, { dup: false, event: 'FINISH', at: _fmt(when), size: st.size,
                                 started: _fmt(st.at), mins: Math.round(secs / 6) / 10 });
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}

/** Label E1:F1 once - the form only created A-D. */
function _headers(sh) {
  const h = sh.getRange(1, COL.event, 1, 2).getValues()[0];
  if (!String(h[0]).trim() || !String(h[1]).trim()) {
    sh.getRange(1, COL.event, 1, 2).setValues([['Event', 'Size']]);
  }
}

/** Every row already holding this code, oldest first, as {at, event, size}. */
function _rowsFor(sh, code) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const hits = sh.getRange(2, COL.code, last - 1, 1)
    .createTextFinder(code).matchEntireCell(true).matchCase(false).findAll();
  return hits.map(function (h) {
    const r = sh.getRange(h.getRow(), 1, 1, WIDTH).getValues()[0];
    return { at: r[COL.at - 1] instanceof Date ? r[COL.at - 1] : new Date(0),
             event: String(r[COL.event - 1] || '').trim().toUpperCase(),
             size: String(r[COL.size - 1] || '').trim() };
  }).sort(function (a, b) { return a.at - b.at; });
}

function _rows() {
  const sh = _sheet();
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, WIDTH).getValues()
    .filter(function (r) { return String(r[COL.code - 1]).trim(); });
}

/**
 * [[code, 'S'|'F', 'h:mm:ss a', size, startMs], ...] - one entry per sticker,
 * so the phone knows instantly whether a scan is a START, a FINISH or a dup.
 */
function _states() {
  const by = {};
  _rows().forEach(function (r) {
    const code = String(r[COL.code - 1]).trim().toUpperCase();
    const ev = String(r[COL.event - 1] || '').trim().toUpperCase();
    const at = r[COL.at - 1] instanceof Date ? r[COL.at - 1] : null;
    const size = String(r[COL.size - 1] || '').trim();
    if (ev === 'START') {
      if (!by[code]) by[code] = [code, 'S', at ? _fmt(at) : '', size, at ? at.getTime() : 0];
    } else {
      by[code] = [code, 'F', at ? _fmt(at) : '', size || (by[code] ? by[code][3] : ''), 0];
    }
  });
  return Object.keys(by).map(function (k) { return by[k]; });
}

/** v6 phones: [[code, time]] of FINISHED stickers only, so their second scan still reaches FINISH. */
function _doneCodes() {
  return _states().filter(function (s) { return s[1] === 'F'; })
    .map(function (s) { return [s[0], s[2]]; });
}

function _fmt(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'h:mm:ss a');
}
