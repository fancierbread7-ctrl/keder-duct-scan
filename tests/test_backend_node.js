// Runs backend/Code.js against in-memory fakes of the Apps Script services.
//   node tests/test_backend_node.js
const assert = require('assert');
const { load } = require('./fake_gas');

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log('  ok  ' + name); };
const MIN = 60 * 1000;
const T0 = Date.now() - 60 * MIN;                         // an hour ago
const at = m => String(T0 + m * MIN);                     // phone scan time, m minutes after T0
const scan = (g, code, o = {}) => g.doGet({ parameter: { code, v: '7', ...o } });
const data = g => g.grid.slice(1).map(r => [...r]);

// two real pre-v7 rows: single completion scans, no Event/Size columns
const LEGACY = () => [[new Date(T0 - 1440 * MIN), 'PLM', '94', 'PLM-94'],
                      [new Date(T0 - 1430 * MIN), 'STR', '7', 'STR-7']];

t('parse: alias + number, dash optional, zeros and case folded', () => {
  const g = load();
  assert.deepStrictEqual({ ...g.parseCode('DCT-1234') }, { finisher: 'DCT', item: '1234', code: 'DCT-1234' });
  assert.strictEqual(g.parseCode('dct1').code, 'DCT-1');
  assert.strictEqual(g.parseCode(' PLM-0007 ').code, 'PLM-7');
  assert.strictEqual(g.parseCode('STR-0').code, 'STR-0');
  assert.strictEqual(g.parseCode('DC-12'), null);
  assert.strictEqual(g.parseCode('DCTX-12'), null);
  assert.strictEqual(g.parseCode('https://example.com'), null);
  assert.strictEqual(g.parseCode(''), null);
});

t('v7 first scan without a size writes nothing and asks for one', () => {
  const g = load(LEGACY());
  const r = scan(g, 'DCT-1', { t: at(0) });
  assert.strictEqual(r.needSize, true); assert.ok(r.sizes.length > 0);
  assert.strictEqual(data(g).length, 2);
});

t('first scan with a size is a START row: time, finisher, item, code, START, size', () => {
  const g = load(LEGACY());
  const r = scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  assert.strictEqual(r.event, 'START'); assert.strictEqual(r.dup, false); assert.strictEqual(r.size, "20\" x 25'");
  const row = data(g)[2];
  assert.strictEqual(row[0].getTime(), T0);               // the phone's scan time, not the server's
  assert.deepStrictEqual(row.slice(1), ['DCT', '1', 'DCT-1', 'START', "20\" x 25'"]);
  assert.deepStrictEqual([...g.grid[0].slice(4)], ['Event', 'Size']);
});

t('pre-v7 rows are never changed', () => {
  const g = load(LEGACY()); const before = JSON.stringify(LEGACY().map(r => r.map(String)));
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) }); scan(g, 'DCT-1', { t: at(9) }); scan(g, 'PLM-94', { t: at(10) });
  assert.strictEqual(JSON.stringify(data(g).slice(0, 2).map(r => r.slice(0, 4).map(String))), before);
});

t('second scan inside the 30 s hold is ignored', () => {
  const g = load();
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  const r = scan(g, 'DCT-1', { t: String(T0 + 25 * 1000) });
  assert.strictEqual(r.held, true); assert.strictEqual(r.dup, true); assert.strictEqual(data(g).length, 1);
});

t('second scan after the hold is the FINISH, size carried over, minutes reported', () => {
  const g = load();
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  const r = scan(g, 'DCT-1', { t: at(14) });
  assert.strictEqual(r.event, 'FINISH'); assert.strictEqual(r.dup, false);
  assert.strictEqual(r.mins, 14); assert.strictEqual(r.size, "20\" x 25'");
  assert.deepStrictEqual(data(g)[1].slice(1), ['DCT', '1', 'DCT-1', 'FINISH', "20\" x 25'"]);
});

t('a size sent with the finish scan does not change the start size', () => {
  const g = load();
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  assert.strictEqual(scan(g, 'DCT-1', { size: "20\" x 5'", t: at(5) }).size, "20\" x 25'");
});

t('third scan is a duplicate, nothing written', () => {
  const g = load();
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) }); scan(g, 'DCT-1', { t: at(14) });
  const r = scan(g, 'DCT-1', { t: at(20) });
  assert.strictEqual(r.dup, true); assert.strictEqual(r.event, 'FINISH'); assert.strictEqual(data(g).length, 2);
});

t('a pre-v7 sticker is already finished: any new scan is a duplicate', () => {
  const g = load(LEGACY());
  const r = scan(g, 'PLM-0094', { size: "24\" x 4'", t: at(0) });
  assert.strictEqual(r.dup, true); assert.strictEqual(data(g).length, 2);
});

t('dup and finish are found through zero-padding / lowercase / missing dash', () => {
  const g = load();
  scan(g, 'DCT-1234', { size: "12\" x 8'", t: at(0) });
  assert.strictEqual(scan(g, 'dct01234', { t: at(5) }).event, 'FINISH');
  for (const c of ['DCT-01234', 'dct-1234', 'DCT1234']) assert.strictEqual(scan(g, c, { t: at(6) }).dup, true, c);
  assert.strictEqual(data(g).length, 2);
});

t('same number, different finisher is a different duct', () => {
  const g = load();
  scan(g, 'DCT-5', { size: "24\" x 4'", t: at(0) });
  assert.strictEqual(scan(g, 'PLM-5', { size: "24\" x 4'", t: at(0) }).event, 'START');
});

t('a size not on the list counts as no size', () => {
  const g = load();
  assert.strictEqual(scan(g, 'DCT-1', { size: "99\" x 1'", t: at(0) }).needSize, true);
  assert.strictEqual(data(g).length, 0);
});

t('old v6 phones (no v, no size) are still recorded, never lost', () => {
  const g = load();
  const a = g.doGet({ parameter: { code: 'STR-9' } });
  assert.strictEqual(a.event, 'START'); assert.strictEqual(a.dup, false);
  assert.deepStrictEqual(data(g)[0].slice(4), ['START', '']);
  const b = g.doPost({ postData: { contents: JSON.stringify({ code: 'CTR-3' }) } });
  assert.strictEqual(b.event, 'START'); assert.strictEqual(data(g).length, 2);
});

t('phone time is used for offline scans, but a wild clock falls back to server time', () => {
  const g = load();
  scan(g, 'DCT-1', { size: "20\" x 25'", t: String(Date.now() - 5 * 3600 * 1000) });   // 5 h late: kept
  assert.ok(Math.abs(data(g)[0][0].getTime() - (Date.now() - 5 * 3600 * 1000)) < 1000);
  scan(g, 'DCT-2', { size: "20\" x 25'", t: String(Date.now() + 3600 * 1000) });       // 1 h ahead: rejected
  assert.ok(Math.abs(data(g)[1][0].getTime() - Date.now()) < 5000);
  scan(g, 'DCT-3', { size: "20\" x 25'", t: 'garbage' });
  assert.ok(Math.abs(data(g)[2][0].getTime() - Date.now()) < 5000);
});

t('unknown alias and junk are refused, not written', () => {
  const g = load();
  const a = scan(g, 'XYZ-5', { size: "20\" x 25'" }); assert.strictEqual(a.ok, false); assert.match(a.error, /Unknown finisher XYZ/);
  const b = scan(g, 'hello'); assert.strictEqual(b.ok, false); assert.match(b.error, /Not a duct label/);
  assert.strictEqual(data(g).length, 0);
});

t('?codes=2 gives each sticker once: started (with size + start time) or finished', () => {
  const g = load(LEGACY());
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  scan(g, 'DCT-2', { size: "12\" x 8'", t: at(1) }); scan(g, 'DCT-2', { t: at(9) });
  const r = g.doGet({ parameter: { codes: '2' } });
  assert.strictEqual(r.hold, 30); assert.ok(r.sizes.includes("20\" x 25'") && r.sizes.includes('Other'));
  const m = Object.fromEntries(r.codes.map(c => [c[0], c]));
  assert.deepStrictEqual(Object.keys(m).sort(), ['DCT-1', 'DCT-2', 'PLM-94', 'STR-7']);
  assert.strictEqual(m['DCT-1'][1], 'S'); assert.strictEqual(m['DCT-1'][3], "20\" x 25'"); assert.strictEqual(m['DCT-1'][4], T0);
  assert.strictEqual(m['DCT-2'][1], 'F'); assert.strictEqual(m['DCT-2'][3], "12\" x 8'");
  assert.strictEqual(m['PLM-94'][1], 'F');
});

t('?codes=1 (v6 phones) lists only finished stickers, so their 2nd scan can finish', () => {
  const g = load(LEGACY());
  scan(g, 'DCT-1', { size: "20\" x 25'", t: at(0) });
  const r = g.doGet({ parameter: { codes: '1' } });
  assert.deepStrictEqual(r.codes.map(c => c[0]).sort(), ['PLM-94', 'STR-7']);
});

t('setup is idempotent and writes nothing', () => {
  const g = load(LEGACY());
  g.setup(); g.setup(); assert.strictEqual(data(g).length, 2);
});

console.log(pass + ' passed');
