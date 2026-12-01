// One request against the real backend/Code.js, with the sheet kept in a JSON file.
//   node gas_bridge.js <state.json> <hold seconds> '<query params as JSON>'
// Prints the JSON the web app would answer. Used by test_e2e.py.
const fs = require('fs');
const { load } = require('./fake_gas');
const [file, hold, params] = process.argv.slice(2);
const rev = (k, v) => (v && v.$d !== undefined ? new Date(v.$d) : v);
const rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'), rev) : [];
const g = load(rows, src => src.replace(/const HOLD_SEC = \d+;/, 'const HOLD_SEC = ' + Number(hold) + ';'));
g.grid[0].push('Event', 'Size');
const out = g.doGet({ parameter: JSON.parse(params) });
fs.writeFileSync(file, JSON.stringify(g.grid.slice(1).map(r => r.map(v => (v instanceof Date ? { $d: v.getTime() } : v)))));
process.stdout.write(JSON.stringify(out));
