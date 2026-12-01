// In-memory fakes of the Apps Script services, running the real backend/Code.js.
// Used by test_backend_node.js and, through gas_bridge.js, by test_e2e.py.
const fs = require('fs'), path = require('path'), vm = require('vm');

function load(seedRows, patch) {
  // grid[0] is the header row (sheet row 1); grid[i] is sheet row i+1
  const grid = [['Timestamp ', 'Finisher', 'Item #', 'Barcode']].concat(seedRows || []);
  const props = {};
  const cell = (r, c) => (grid[r - 1] || [])[c - 1];
  const sheet = {
    getLastRow: () => grid.length,
    appendRow: r => grid.push(r.slice()),
    getRange: (row, col, n = 1, w = 1) => ({
      getValue: () => cell(row, col),
      getValues: () => Array.from({ length: n }, (_, i) =>
        Array.from({ length: w }, (_, j) => { const v = cell(row + i, col + j); return v === undefined ? '' : v; })),
      setValues: vals => vals.forEach((vr, i) => vr.forEach((v, j) => {
        const r = grid[row - 1 + i] || (grid[row - 1 + i] = []);
        r[col - 1 + j] = v;
      })),
      createTextFinder: text => {
        const f = {
          matchEntireCell: () => f, matchCase: () => f,
          findAll: () => {
            const out = [];
            for (let i = 0; i < n; i++) {
              if (String(cell(row + i, col)).toUpperCase() === String(text).toUpperCase()) {
                const r = row + i; out.push({ getRow: () => r });
              }
            }
            return out;
          }
        };
        return f;
      }
    })
  };
  const ss = { getId: () => 'SHEET', getUrl: () => 'u', getSheetByName: n => n === 'Form Responses 1' ? sheet : null,
               getSheets: () => [sheet], deleteSheet() {} };
  const item = () => { const o = { setTitle: () => o, setChoiceValues: () => o, setRequired: () => o }; return o; };
  const form = { setDescription: () => form, addListItem: item, addTextItem: item, setDestination() {},
                 getId: () => 'FORM', getEditUrl: () => 'e' };
  const ctx = {
    grid,
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => props[k] || null, setProperties: o => Object.assign(props, o) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    FormApp: { create: () => form, openById: () => form, DestinationType: { SPREADSHEET: 1 } },
    SpreadsheetApp: { create: () => ss, openById: () => ss, flush() {} },
    Utilities: { sleep() {}, formatDate: d => d.toISOString().slice(11, 19) },
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ setMimeType: () => JSON.parse(s) }) },
    Logger: { log() {} }, Date, JSON, String, Number, Math, Object, isFinite
  };
  vm.createContext(ctx);
  let src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'Code.js'), 'utf8');
  if (patch) src = patch(src);
  vm.runInContext(src, ctx);
  return ctx;
}

module.exports = { load };
