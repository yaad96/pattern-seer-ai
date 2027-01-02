/**
 * Jersey HD Studio: the Google Sheet log. Script version 3 (2027-01-02).
 *
 * The app sends one row for each event: a job's end, tokens added or taken back, and a bKash payment sent,
 * approved or rejected. This script writes every row once into the log tab, copies each checked bKash payment
 * (approved or rejected) into a second tab, "bKash", and copies every token-moving transaction (top-ups, approved
 * bKash top-ups, charged jobs/retries, and take-backs) into a third tab, "Tokens".
 *
 * To put it in, or to update it:
 *   1. In the sheet: Extensions > Apps Script. Select everything in the editor, delete it, paste this whole text, Save.
 *   2. Deploy > Manage deployments > the pencil (Edit) > Version: "New version" > Deploy.
 *      The web app's address stays the same, so nothing changes in the app.
 * (A first set-up instead uses Deploy > New deployment > Web app, "Execute as: Me", "Who has access: Anyone".)
 *
 * Keep this text private: the line below is the password the app uses to write here.
 */
const SECRET = __SECRET__;
const VERSION = 3;
const LOG_TAB = 'Log'; // the log tab's name in a sheet that has none yet (an existing log tab is found by its header)
const PAY_TAB = 'bKash';
const TOKEN_TAB = 'Tokens';
const KEEP = 20000; // a Row ID is looked for in this many of the newest rows
const PAY_RESULTS = { 'bKash payment approved': 'Approved', 'bKash payment rejected': 'Rejected' };
// The bKash tab's columns: [its heading, the log column it is copied from]
const PAY_COLUMNS = [
  ['Checked (Bangladesh)', 'Time (Bangladesh)'], ['Customer', 'Customer'], ['Result', 'Result'],
  ['Taka', 'bKash package taka'], ['Tokens added', 'Tokens added'], ['TrxID', 'bKash TrxID'],
  ['Sent from', 'bKash sender'], ['Checked by', 'Checked by'], ['Reason', 'Reason'],
  ['Tokens left after', 'Tokens left after'], ['Sent (Bangladesh)', 'bKash sent (Bangladesh)'],
  ['Package tokens', 'bKash package tokens'], ['Client ID', 'Client ID'], ['Machine', 'Machine'], ['Row ID', 'Row ID'],
];
// The Tokens tab's columns (every event that changes a customer's token purse, 1 row per transaction/job).
const TOKEN_COLUMNS = [
  'Time (Bangladesh)', 'Customer', 'Client ID', 'Type', 'Token Change (+/-)', 'Tokens Added', 'Tokens Charged',
  'Balance After', 'Taka Received (৳)', 'Details', 'bKash TrxID', 'Done By', 'Job ID', 'Real Cost (USD)',
  'Machine', 'Row ID',
];
// Always kept as text, exactly as sent: a phone number keeps its first 0, and TrxID / IDs stay as text.
const TEXT_COLUMNS = {
  'bKash TrxID': true, 'bKash sender': true, 'Client ID': true, TrxID: true, 'Sent from': true,
  'Job ID': true, 'Row ID': true,
};

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return answer({ ok: false, error: 'not JSON' });
  }
  if (!body || typeof body !== 'object' || body.secret !== SECRET) return answer({ ok: false, error: 'wrong secret' });
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (err) {
    return answer({ ok: false, error: 'busy' });
  }
  try {
    return answer(write(body));
  } catch (err) {
    return answer({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

/** Opened in a browser, the web app only says which script answers (no data, nothing written). */
function doGet() {
  return answer({ ok: true, app: 'Jersey HD Studio sheet log', version: VERSION });
}

function answer(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function write(body) {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  var columns = Array.isArray(body.columns) ? body.columns.map(String) : [];
  var rows = Array.isArray(body.rows) ? body.rows : [];
  var log = logTab(book);
  var header = headerOf(log, columns);
  var have = idsIn(log, header);
  var fresh = [];
  var added = [];
  rows.forEach(function (row) {
    if (!row || typeof row !== 'object') return;
    var id = String(row['Row ID'] || '');
    if (!id) return;
    added.push(id); // delivered, whether written now or already here
    if (have[id]) return;
    have[id] = true;
    fresh.push(header.map(function (name) { return cell(row[name], name); }));
  });
  if (fresh.length) log.getRange(log.getLastRow() + 1, 1, fresh.length, header.length).setValues(fresh);
  var payments = syncPayments(book, log, header, rows);
  var tokens = syncTokens(book, log, header, rows);
  return {
    ok: true, version: VERSION, written: fresh.length, added: added, payments: payments, tokens: tokens,
    sheet_url: book.getUrl(),
  };
}

/** The log tab: the one whose first row has the log's headings (whatever it is called), else a new one. */
function logTab(book) {
  var sheets = book.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var sheet = sheets[i];
    var name = sheet.getName();
    if (name === PAY_TAB || name === TOKEN_TAB || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) continue;
    var first = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
    if (first.indexOf('Row ID') >= 0 && first.indexOf('Event') >= 0) return sheet;
  }
  return book.getSheetByName(LOG_TAB) || book.insertSheet(LOG_TAB);
}

/** A tab's headings, with any of `columns` it lacks added at the end; the heading row is bold and stays in view. */
function headerOf(sheet, columns) {
  var width = sheet.getLastColumn();
  var header = sheet.getLastRow() >= 1 && width >= 1 ? sheet.getRange(1, 1, 1, width).getValues()[0].map(String) : [];
  while (header.length && header[header.length - 1] === '') header.pop();
  var missing = columns.filter(function (name) { return header.indexOf(name) < 0; });
  if (missing.length) {
    sheet.getRange(1, header.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    header = header.concat(missing);
  }
  if (header.length && sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
  return header;
}

/** The Row IDs in a tab's newest KEEP rows. */
function idsIn(sheet, header) {
  var col = header.indexOf('Row ID') + 1;
  var last = sheet.getLastRow();
  var have = {};
  if (col < 1 || last < 2) return have;
  var first = Math.max(2, last - KEEP + 1);
  sheet.getRange(first, col, last - first + 1, 1).getValues().forEach(function (r) {
    if (r[0] !== '') have[String(r[0])] = true;
  });
  return have;
}

/** A value as its cell: TEXT_COLUMNS always stay exact text; other numbers stay numbers; text never becomes a formula. */
function cell(value, column) {
  if (value === null || value === undefined) return '';
  if (TEXT_COLUMNS[column]) {
    if (value === '') return '';
    return "'" + (typeof value === 'string' ? value : String(value));
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) return value;
  var text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === '') return '';
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

/**
 * The bKash tab: one row for each payment that was checked. It is filled from the log tab, so a payment whose log
 * row arrived before this script was put in is copied too, and no payment is copied twice (by its Row ID).
 * It runs when the tab is new/empty, on "Check the sheet" (rows empty), or when rows just sent include a checked payment.
 */
function syncPayments(book, log, header, rows) {
  var tab = book.getSheetByName(PAY_TAB);
  var isNew = !tab;
  var isEmpty = isNew || tab.getLastRow() < 2;
  var wanted = isEmpty || rows.length === 0 || rows.some(function (row) { return row && PAY_RESULTS[row.Event]; });
  if (!wanted) return 0;
  if (isNew) tab = book.insertSheet(PAY_TAB, book.getSheets().length);
  var payHeader = headerOf(tab, PAY_COLUMNS.map(function (pair) { return pair[0]; }));
  var eventCol = header.indexOf('Event') + 1;
  var idCol = header.indexOf('Row ID') + 1;
  var last = log.getLastRow();
  if (eventCol < 1 || idCol < 1 || last < 2) return 0;
  var first = Math.max(2, last - KEEP + 1);
  var count = last - first + 1;
  var events = log.getRange(first, eventCol, count, 1).getValues();
  var ids = log.getRange(first, idCol, count, 1).getValues();
  var have = idsIn(tab, payHeader);
  var from = {};
  PAY_COLUMNS.forEach(function (pair) { from[pair[0]] = pair[1]; });
  var out = [];
  for (var i = 0; i < count; i++) {
    var result = PAY_RESULTS[String(events[i][0])];
    var id = String(ids[i][0]);
    if (!result || !id || have[id]) continue;
    have[id] = true;
    var values = log.getRange(first + i, 1, 1, header.length).getValues()[0];
    var row = { Result: result };
    header.forEach(function (name, j) { if (name !== '' && !(name in row)) row[name] = values[j]; });
    out.push(payHeader.map(function (name) { return cell(row[from[name] || name], name); }));
  }
  if (out.length) tab.getRange(tab.getLastRow() + 1, 1, out.length, payHeader.length).setValues(out);
  return out.length;
}

function toNum(value) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean') return 0;
  var n = Number(value);
  return isFinite(n) ? n : 0;
}

function isTokenRow(row) {
  if (!row || typeof row !== 'object') return false;
  return toNum(row['Tokens added']) !== 0 || toNum(row['Tokens charged']) !== 0;
}

function tokenTypeOf(eventName, added, charged) {
  var ev = String(eventName || '');
  if (ev === 'bKash payment approved') return 'bKash Top-up';
  if (added < 0) return 'Take-back';
  if (added > 0) return 'Top-up';
  if (charged > 0) return ev.indexOf('Made again') === 0 ? 'Job Retry Charge' : 'Job Charge';
  return ev;
}

/**
 * The Tokens tab: one row for every event that changes a customer's token balance (top-ups, approved bKash top-ups,
 * charged jobs/retries, and take-backs). Filled in one batch read from the log tab so past token transactions
 * backfill automatically on first run (or empty tab / "Check the sheet") without duplicates (by Row ID), and
 * SUM(Token Change) reconciles to each customer's balance.
 */
function syncTokens(book, log, header, rows) {
  var tab = book.getSheetByName(TOKEN_TAB);
  var isNew = !tab;
  var isEmpty = isNew || tab.getLastRow() < 2;
  var wanted = isEmpty || rows.length === 0 || rows.some(isTokenRow);
  if (!wanted) return 0;
  if (isNew) tab = book.insertSheet(TOKEN_TAB, book.getSheets().length);
  var tokHeader = headerOf(tab, TOKEN_COLUMNS);
  var last = log.getLastRow();
  if (header.indexOf('Row ID') < 0 || last < 2) return 0;
  var first = Math.max(2, last - KEEP + 1);
  var count = last - first + 1;
  var all = log.getRange(first, 1, count, header.length).getValues();
  var idx = {};
  header.forEach(function (name, j) { if (name !== '' && !(name in idx)) idx[name] = j; });
  var have = idsIn(tab, tokHeader);
  var out = [];

  function pick(values, name) {
    return name in idx ? values[idx[name]] : '';
  }

  for (var i = 0; i < count; i++) {
    var values = all[i];
    var id = String(pick(values, 'Row ID') || '');
    if (!id || have[id]) continue;
    var added = toNum(pick(values, 'Tokens added'));
    var charged = toNum(pick(values, 'Tokens charged'));
    if (added === 0 && charged === 0) continue;
    have[id] = true;
    var eventName = String(pick(values, 'Event') || '');
    var change = added - charged;
    var details = charged > 0
      ? (pick(values, 'Token items') || pick(values, 'What was asked'))
      : pick(values, 'Top-up note');
    var doneBy = added !== 0
      ? (pick(values, 'Added by') || pick(values, 'Checked by') || pick(values, 'Login'))
      : pick(values, 'Login');
    var mapped = {
      'Time (Bangladesh)': pick(values, 'Time (Bangladesh)'),
      'Customer': pick(values, 'Customer'),
      'Client ID': pick(values, 'Client ID'),
      'Type': tokenTypeOf(eventName, added, charged),
      'Token Change (+/-)': change,
      'Tokens Added': added !== 0 ? added : '',
      'Tokens Charged': charged > 0 ? charged : '',
      'Balance After': pick(values, 'Tokens left after'),
      'Taka Received (৳)': added > 0 ? pick(values, 'Taka received') : '',
      'Details': details,
      'bKash TrxID': pick(values, 'bKash TrxID'),
      'Done By': doneBy,
      'Job ID': pick(values, 'Job ID'),
      'Real Cost (USD)': charged > 0 ? pick(values, 'Real cost (USD)') : '',
      'Machine': pick(values, 'Machine'),
      'Row ID': id,
    };
    out.push(tokHeader.map(function (name) { return cell(mapped[name], name); }));
  }

  if (out.length) {
    var startRow = tab.getLastRow() + 1;
    tab.getRange(startRow, 1, out.length, tokHeader.length).setValues(out);
    var timeCol = tokHeader.indexOf('Time (Bangladesh)') + 1;
    if (timeCol > 0) tab.getRange(startRow, timeCol, out.length, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
    var changeCol = tokHeader.indexOf('Token Change (+/-)') + 1;
    if (changeCol > 0) tab.getRange(startRow, changeCol, out.length, 1).setNumberFormat('+#,##0;-#,##0;0');
  }
  return out.length;
}
