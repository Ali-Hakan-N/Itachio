// Options kept on this computer (settings.json in the user data folder).
const fs = require('node:fs');
const path = require('node:path');

const KEYS = ['autoRunes', 'autoSpells', 'autoItems', 'autoSwap', 'openAtLogin'];

// Auto pick order swap is on by default since 1.15. Files saved before that (no swapDefault
// mark) are switched on too; the mark is written with the next save, so turning it off sticks.
function createSettings(file) {
  const load = () => {
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch {
      /* none yet */
    }
    return saved.swapDefault ? saved : { ...saved, autoSwap: true, swapDefault: true };
  };
  // Changes only the known keys, as booleans; returns what is saved
  const save = (changes) => {
    const saved = { ...load() };
    for (const key of KEYS) if (key in changes) saved[key] = !!changes[key];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(saved));
    return saved;
  };
  return { load, save };
}

module.exports = { createSettings, KEYS };
