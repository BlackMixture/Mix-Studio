'use strict';
const fs = require('node:fs');
const path = require('node:path');
const MODES = ['auto', 'low', 'balanced', 'high'];
function modeValue(value) {
  if (!MODES.includes(value)) throw Object.assign(new Error('Choose Automatic, Low VRAM, Balanced, or High VRAM.'), { status: 400, code: 'native_invalid_memory_mode' });
  return value;
}
function createNativePerformance(file) {
  let memoryMode = 'auto', warning = null;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version !== 1) throw new Error('Unsupported settings');
    memoryMode = modeValue(saved.memoryMode);
  } catch (error) {
    if (error.code !== 'ENOENT') warning = 'Saved GPU memory settings could not be read. Automatic is selected.';
  }
  return {
    status() { return { memoryMode, supportedModes: [...MODES], warning, changesQuality: false, requiresIdle: true }; },
    save(value) {
      const next = modeValue(value);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = file + '.new';
      try {
        fs.writeFileSync(temporary, JSON.stringify({ version: 1, memoryMode: next }) + '\n', { mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (error) { try { fs.unlinkSync(temporary); } catch {} throw error; }
      memoryMode = next; warning = null;
      return this.status();
    },
  };
}
module.exports = { createNativePerformance, modeValue };
