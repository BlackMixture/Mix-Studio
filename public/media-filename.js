(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixMediaFilename = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';

  // Download names are derived at save time. Stored media paths and gallery
  // records stay unchanged, including assets created before smart naming.
  const MAX_FILENAME_BYTES = 180;
  const EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'wav', 'mp3', 'flac', 'm4a', 'ogg', 'zip']);
  const MODELS = {
    krea2: 'krea-2', krea: 'krea-2', h3: 'minimax-h3', minimax_h3: 'minimax-h3',
    ltx: 'ltx-2.3', ltx23: 'ltx-2.3', ltx25: 'ltx-2.5', ltx25_alpha: 'ltx-2.5',
    ltx_faceid: 'ltx-face-id', eros: '10eros', wan: 'wan-2.2', wan22: 'wan-2.2',
    scail: 'scail-2', scail2: 'scail-2', qwen: 'qwen-edit', qwenedit: 'qwen-edit', qwen21: 'qwen-2.1',
    klein4: 'klein-4b', klein9: 'klein-9b', klein: 'klein', flux: 'flux',
  };
  const PROCESS_ENGINES = new Set(['video_alpha_export', 'video_upscale', 'video_interpolate', 'upscale']);
  const TRAILING_WORDS = new Set(['a', 'an', 'and', 'at', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);

  function text(value) {
    return String(value == null ? '' : value).normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();
  }
  function bytes(value) { return new TextEncoder().encode(value).length; }
  function bounded(value, limit) {
    let result = '';
    for (const char of value) {
      if (bytes(result + char) > limit) break;
      result += char;
    }
    return result.replace(/-+$/g, '');
  }
  function slug(value) {
    return text(value).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  }
  function phrase(value, prompt) {
    let raw = text(value).replace(/\.(?:png|jpe?g|webp|gif|mp4|webm|mov)$/i, '');
    if (prompt) {
      raw = raw.replace(/^(?:please\s+)?(?:create|generate|make|render|show|depict|illustrate|animate)\s+(?:(?:an?|the)\s+)?(?:image|picture|photo|photograph|illustration|painting|render|scene|video|animation)\s+(?:of|showing|that shows)\s+/i, '')
        .replace(/^(?:please\s+)?(?:create|generate|make|render|show|depict|illustrate|animate)\s+/i, '')
        .replace(/^(?:an?|the)\s+/i, '');
    }
    const words = raw.split(/\s+/).slice(0, 8);
    while (words.length > 1 && TRAILING_WORDS.has(words[words.length - 1].toLowerCase())) words.pop();
    const safe = slug(words.join(' '));
    if (bytes(safe) <= 64) return safe;
    const short = bounded(safe, 64);
    const boundary = short.lastIndexOf('-');
    return boundary > 24 ? short.slice(0, boundary) : short;
  }
  function storedName(value) { return String(value || '').replace(/\\/g, '/').replace(/^\/+/, ''); }
  function asset(item, file, mediaKind) {
    const name = storedName(file);
    if (!name) return null;
    if (mediaKind !== 'image') {
      const media = [...(item.videos || []), ...(item.downloads || [])].find(value => storedName(value.file) === name);
      if (media) return { media, file: media.file };
    }
    if (mediaKind === 'video') return null;
    if (storedName(item.upscaled) === name) return { file, kind: 'upscaled' };
    if (storedName(item.file) === name) return { file, kind: item.mode === 'video' ? 'poster' : 'original' };
    if (storedName(item.sourceFile) === name) return { file, kind: 'source' };
    const composite = (item.composites || []).find(value => storedName(value.file) === name);
    if (composite) return { media: composite, file, kind: composite.type || 'composite' };
    for (const [layout, value] of Object.entries(item.strengthHunt?.layouts || {})) {
      if (storedName(value.file) === name) return { file, kind: 'strength-hunt-' + layout };
    }
    return null;
  }
  function sourceMedia(item, media) {
    const entries = [...(item.videos || []), ...(item.downloads || [])], seen = new Set();
    let current = media;
    while (current && !seen.has(current)) {
      seen.add(current);
      const info = current.info || {};
      const id = info.sourceVideoId || info.parentVideoId;
      const source = id && entries.find(value => value.id === id);
      if (!source) break;
      current = source;
    }
    return current;
  }
  function kindName(item, media, kind) {
    const info = media?.info || {};
    if (kind) {
      if (kind === 'upscaled') return [slug(item.upscaleMethod || item.upscaleEngine || '').replace(/^native-/, ''), 'upscaled'].filter(Boolean).join('-');
      return slug(kind);
    }
    if (info.transparent === true || info.processed === 'alpha-export') {
      const preset = info.format === 'gif' ? info.gifSize || 'original' : info.format === 'webm' ? info.quality || 'lossless' : '';
      return ['transparent', slug(preset)].filter(Boolean).join('-');
    }
    if (info.alphaMatte === true || info.processed === 'alpha' || info.engine === 'ltx25_alpha') return 'alpha-matte';
    if (info.processed === 'upscale' || info.engine === 'video_upscale') return [slug(info.upscaleEngine || info.method || ''), 'upscaled'].filter(Boolean).join('-');
    if (info.processed === 'interpolate' || info.engine === 'video_interpolate') return 'smooth' + ([2, 4].includes(Number(info.smooth)) ? '-' + info.smooth + 'x' : '');
    return media ? 'video' : item.mode === 'video' ? 'poster' : 'image';
  }
  function stableId(value) {
    // Hash the complete identity: ids sharing a timestamp/prefix still differ.
    let hash = 2166136261;
    for (const char of String(value)) { hash ^= char.codePointAt(0); hash = Math.imul(hash, 16777619); }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }
  function datePart(value) {
    if (value === undefined || value === null || value === '') return '';
    const stamp = typeof value === 'number' ? value : /^\d{11,14}$/.test(String(value)) ? Number(value) : value;
    const date = new Date(stamp);
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10).replace(/-/g, '') : '';
  }
  function stem(item = {}, options = {}) {
    item = item || {};
    const matched = !options.media && options.file ? asset(item, options.file) || {} : {};
    const media = options.media || matched.media;
    const source = sourceMedia(item, media);
    const title = [media?.customName, media?.name, media?.title, item.customName, item.name, item.title].map(text).find(Boolean);
    const prompt = source?.info?.motionPrompt || source?.info?.prompt || item.prompt || item.refinedPrompt || options.fallback || 'Mix Studio';
    const description = phrase(title || prompt, !title) || 'mix-studio';
    let engine = media?.info?.engine || (item.mode === 'edit' ? item.editEngine : item.imageEngine) || item.nativeParams?.engine || item.engine;
    if (PROCESS_ENGINES.has(engine)) engine = source?.info?.engine;
    const model = MODELS[engine] || '';
    const kind = bounded(kindName(item, media, options.kind || matched.kind), 40);
    const file = options.file || media?.file || item.file || '';
    const identity = [item.id || '', media?.id || '', storedName(file)].join('|');
    const id = stableId(identity === '||' ? JSON.stringify([prompt, item.seed, media?.info?.seed]) : identity);
    const date = datePart(media?.createdAt ?? item.createdAt);
    const suffix = [model, kind, date, id].filter(Boolean).join('-');
    // The desktop default-save-folder sanitizer also caps stems at 120
    // characters. Stay within that limit so it never cuts off the asset ID.
    return bounded(description, 120 - bytes(suffix) - 1) + '-' + suffix;
  }
  function filename(item, options = {}) {
    const file = options.file || options.media?.file || item?.file || '';
    const raw = String(options.extension || /\.([a-z0-9]+)$/i.exec(file)?.[1] || 'png').replace(/^\./, '').toLowerCase();
    const extension = EXTENSIONS.has(raw) ? raw : 'png';
    return stem(item, options) + '.' + extension;
  }
  function disposition(value) {
    // ASCII fallback works with Android's URLUtil; filename* retains Unicode
    // for clients that implement RFC 5987. Neither field accepts header text.
    const safe = text(value).replace(/[\\/<>:"|?*]/g, '-');
    const ascii = safe.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '-').replace(/-+/g, '-');
    const encoded = encodeURIComponent(safe).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
  }
  return Object.freeze({ stem, filename, disposition, asset, MAX_FILENAME_BYTES });
});
