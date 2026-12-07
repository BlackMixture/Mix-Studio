(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixQueueHardware = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const finite = (value, min = 0, max = Infinity) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const percent = (value) => finite(value, 0, 100);
  const percentage = (value) => value === null ? 'Unavailable' : `${Math.round(value)}%`;
  function memory(used, total) {
    const validTotal = finite(total, 1), validUsed = finite(used, 0, validTotal ?? -1);
    return { used: validUsed, total: validTotal, percent: validUsed !== null && validTotal !== null ? validUsed / validTotal * 100 : null };
  }
  function bytes(value) {
    if (finite(value) === null) return 'Unavailable';
    return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(value / 1024 ** 2)} MiB`;
  }
  function memoryText(value) {
    return value.used === null || value.total === null ? 'Unavailable' : `${bytes(value.used)} / ${bytes(value.total)}`;
  }
  function view(snapshot, now = Date.now()) {
    const sampledAt = finite(snapshot?.sampledAt, 1);
    const stale = sampledAt !== null && (now - sampledAt > 15000 || now < sampledAt - 5000);
    const valid = sampledAt !== null && !stale;
    const gpuRows = valid && snapshot?.gpuStatus === 'available' && Array.isArray(snapshot.gpus) ? snapshot.gpus.slice(0, 128) : [];
    const gpus = gpuRows.map((gpu, index) => ({
      index: Number.isInteger(gpu.index) && gpu.index >= 0 ? gpu.index : index,
      name: typeof gpu.name === 'string' && gpu.name ? gpu.name.slice(0, 200) : 'Graphics processor',
      usage: percent(gpu.utilizationPercent),
      memory: memory(gpu.memoryUsedBytes, gpu.memoryTotalBytes),
      temperature: finite(gpu.temperatureC, 0, 150),
    }));
    const loads = gpus.map((gpu) => gpu.usage).filter((value) => value !== null);
    return {
      status: stale ? 'Sample out of date' : valid ? 'Live' : 'Unavailable',
      sampledAt, stale,
      cpu: valid ? percent(snapshot.cpu?.usagePercent) : null,
      cpuModel: valid && typeof snapshot.cpu?.model === 'string' ? snapshot.cpu.model.trim().slice(0, 500) || null : null,
      cores: valid ? finite(snapshot.cpu?.cores, 1) : null,
      memory: valid ? memory(snapshot.memory?.usedBytes, snapshot.memory?.totalBytes) : memory(null, null),
      gpus, gpuUsage: loads.length ? Math.max(...loads) : null,
      gpuLabel: gpus.length > 1 ? 'GPU peak' : 'GPU',
    };
  }
  function meter(value) {
    return value === null ? '' : `<span class="queue-hardware-meter" aria-hidden="true"><i style="width:${value.toFixed(1)}%"></i></span>`;
  }
  function metric(label, value, detail = '') {
    return `<div class="queue-hardware-metric"><span>${escape(label)}</span><strong${value === null ? ' class="unavailable"' : ''}>${percentage(value)}</strong>${meter(value)}${detail ? `<small>${escape(detail)}</small>` : ''}</div>`;
  }
  function render(root, snapshot, now = Date.now()) {
    if (!root) return;
    const data = view(snapshot, now);
    const status = root.querySelector('[data-hardware-status]');
    status.textContent = data.status;
    status.dataset.state = data.status === 'Live' ? 'live' : 'unavailable';
    status.title = data.sampledAt ? `Sampled ${new Date(data.sampledAt).toLocaleTimeString()}` : 'Waiting for hardware measurements';
    root.querySelector('[data-hardware-summary]').innerHTML = metric('CPU', data.cpu) + metric('RAM', data.memory.percent) + metric(data.gpuLabel, data.gpuUsage);
    const rows = data.gpus.map((gpu) => `<section class="queue-hardware-gpu"><h4>GPU ${gpu.index} · ${escape(gpu.name)}</h4><div class="queue-hardware-gpu-metrics">${metric('GPU load', gpu.usage)}${metric('VRAM', gpu.memory.percent, memoryText(gpu.memory))}</div><p>Temperature <b>${gpu.temperature === null ? 'Unavailable' : `${Math.round(gpu.temperature)} °C`}</b></p></section>`).join('');
    root.querySelector('[data-hardware-details]').innerHTML = `<div class="queue-hardware-system">${data.cpuModel ? `<span class="queue-hardware-cpu">${escape(data.cpuModel)}</span>` : ''}<span>CPU <b>${data.cores === null ? 'Unavailable' : `${data.cores} logical cores`}</b></span><span>RAM <b>${escape(memoryText(data.memory))}</b></span></div>${rows || '<p class="queue-hardware-missing">GPU measurements unavailable.</p>'}<p class="queue-hardware-note">System usage on the computer running Mix Studio.</p>`;
  }
  return { view, render, bytes, memoryText };
});
