const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSettings } = require('../src/main/settings');

const fileIn = (...parts) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'itachio-settings-')), ...parts);

test('settings persist the options and ignore anything else', () => {
  const file = fileIn('nested', 'settings.json');
  const s = createSettings(file);
  const swap = { autoSwap: true, swapDefault: true };
  assert.deepEqual(s.load(), swap);
  assert.deepEqual(s.save({ autoRunes: true, autoSpells: 0, evil: 1 }), { ...swap, autoRunes: true, autoSpells: false });
  assert.deepEqual(s.save({ openAtLogin: 1, autoRunes: false }), { ...swap, autoRunes: false, autoSpells: false, openAtLogin: true });
  assert.deepEqual(createSettings(file).load(), { ...swap, autoRunes: false, autoSpells: false, openAtLogin: true });
});

test('auto swap: switched on once for everyone, and stays off when turned off after that', () => {
  const file = fileIn('settings.json');
  fs.writeFileSync(file, JSON.stringify({ autoRunes: true, autoSwap: false }));
  const s = createSettings(file);
  assert.equal(s.load().autoSwap, true);
  assert.equal(s.load().autoRunes, true, 'the other options are kept');
  s.save({ autoSwap: false });
  assert.equal(createSettings(file).load().autoSwap, false);
  s.save({ autoRunes: false });
  assert.equal(createSettings(file).load().autoSwap, false);
});
