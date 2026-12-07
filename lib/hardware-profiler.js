'use strict';

// Read-only device telemetry. One bounded NVIDIA query is shared by all clients;
// nothing polls until a visible interface requests a sample.
const os = require('node:os');
const { execFile } = require('node:child_process');

function csvFields(line) {
  const fields = []; let value = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { fields.push(value.trim()); value = ''; }
    else value += char;
  }
  if (quoted) return [];
  return [...fields, value.trim()];
}
function numeric(value, min, max) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}
function parseNvidia(text) {
  const gpus = [], indices = new Set();
  for (const line of String(text).split(/\r?\n/).filter((line) => line.trim())) {
    const fields = csvFields(line);
    if (fields.length !== 6) continue;
    const [index, name, usage, used, total, temperature] = fields;
    const id = numeric(index, 0, 127), usedMiB = numeric(used, 0, 4 * 1024 * 1024), totalMiB = numeric(total, 1, 4 * 1024 * 1024);
    if (id === null || !Number.isInteger(id) || indices.has(id) || !name || name.length > 200) continue;
    indices.add(id);
    gpus.push({ index: id, name, utilizationPercent: numeric(usage, 0, 100),
      memoryUsedBytes: usedMiB !== null && totalMiB !== null && usedMiB <= totalMiB ? Math.round(usedMiB * 1024 ** 2) : null,
      memoryTotalBytes: totalMiB === null ? null : Math.round(totalMiB * 1024 ** 2),
      temperatureC: numeric(temperature, 0, 150) });
  }
  return gpus;
}
function cpuTimes(cpus) {
  if (!Array.isArray(cpus) || !cpus.length) return null;
  let idle = 0, total = 0;
  for (const cpu of cpus) {
    const values = Object.values(cpu.times || {});
    if (!Number.isFinite(cpu.times?.idle) || !values.length || values.some((value) => !Number.isFinite(value) || value < 0)) return null;
    idle += cpu.times.idle; total += values.reduce((a, b) => a + b, 0);
  }
  return { idle, total, cores: cpus.length };
}

function createHardwareProfiler(options = {}) {
  const system = options.os || os, run = options.execFile || execFile, now = options.now || Date.now;
  const intervalMs = options.intervalMs ?? 2000;
  let cached = null, pending = null, previousCpu = null, previousAt = null;
  function gpuSample() {
    return new Promise((resolve) => {
      try {
        run('nvidia-smi', ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
          { windowsHide: true, shell: false, timeout: 1500, maxBuffer: 64 * 1024, encoding: 'utf8' },
          (error, stdout) => resolve(error ? [] : parseNvidia(stdout)));
      } catch { resolve([]); }
    });
  }
  async function sample() {
    const at = now();
    let cpus = null, cpuModel = null, totalBytes = null, usedBytes = null;
    try {
      const processors = system.cpus();
      cpus = cpuTimes(processors);
      const models = [...new Set((Array.isArray(processors) ? processors : []).map(cpu =>
        typeof cpu.model === 'string' ? cpu.model.trim().replace(/\s+/g, ' ').slice(0, 160) : '').filter(Boolean))];
      cpuModel = models.slice(0, 3).join(' · ') || null;
      const total = system.totalmem(), free = system.freemem();
      if (Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total) {
        totalBytes = total; usedBytes = total - free;
      }
    } catch { /* Missing telemetry stays unavailable. */ }
    const delta = cpus && previousCpu && cpus.cores === previousCpu.cores ? cpus.total - previousCpu.total : 0;
    const idleDelta = cpus && previousCpu ? cpus.idle - previousCpu.idle : -1;
    const usagePercent = delta > 0 && idleDelta >= 0 && idleDelta <= delta ? Math.round((1 - idleDelta / delta) * 1000) / 10 : null;
    const elapsed = previousAt === null ? null : Math.max(0, at - previousAt);
    previousCpu = cpus; previousAt = at;
    const gpus = await gpuSample();
    cached = { sampledAt: at, intervalMs: elapsed, cpu: { usagePercent, cores: cpus?.cores || null, model: cpuModel },
      memory: { totalBytes, usedBytes }, gpus, gpuStatus: gpus.length ? 'available' : 'unavailable', scope: 'system' };
    return cached;
  }
  return {
    async status() {
      if (pending) return structuredClone(await pending);
      if (cached && now() - cached.sampledAt >= 0 && now() - cached.sampledAt < intervalMs) return structuredClone(cached);
      pending = sample().finally(() => { pending = null; });
      return structuredClone(await pending);
    },
  };
}

module.exports = { createHardwareProfiler, parseNvidia, cpuTimes };
