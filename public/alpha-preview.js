(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixAlphaPreview = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const modes = Object.freeze({ checker: 'Cutout · Checkerboard', black: 'Cutout · Black', white: 'Cutout · White', matte: 'Alpha matte', original: 'Original' });
  const transportIcons = {
    play: '<path d="m8 5 11 7-11 7Z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M8 5v14M16 5v14" stroke-width="4"/>',
    sound: '<path d="m11 5-6 4H2v6h3l6 4ZM15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
    muted: '<path d="m11 5-6 4H2v6h3l6 4ZM16 9l6 6m0-6-6 6"/>',
    fullscreen: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
  };
  function transportIcon(button, name, label) {
    if (button.dataset.playerIcon !== name) {
      button.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + transportIcons[name] + '</svg>';
      button.dataset.playerIcon = name;
    }
    button.setAttribute('aria-label', label); button.title = label;
  }
  function renderTransport({ play, mute, seek, time }, value) {
    play.disabled = seek.disabled = !value.sourceAvailable;
    transportIcon(play, value.paused ? 'play' : 'pause', value.paused ? 'Play video' : 'Pause video');
    play.classList.toggle('is-buffering', !!value.buffering);
    play.setAttribute('aria-busy', String(!!value.buffering));
    if (value.buffering) play.title = 'Buffering video';
    transportIcon(mute, value.muted ? 'muted' : 'sound', value.muted ? 'Unmute video' : 'Mute video');
    mute.setAttribute('aria-pressed', String(value.muted));
    seek.max = String(value.duration); seek.value = String(value.time);
    const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
    time.textContent = `${clock(value.time)} / ${clock(value.duration)}`;
    seek.setAttribute('aria-valuetext', `${clock(value.time)} of ${clock(value.duration)}`);
  }
  // Ordinary and alpha playback share the same small, accessible transport.
  // Only the selected video is warmed; gallery thumbnails remain lazy.
  function mountVideo({ video, panel, timeline = null, onError = () => {} }) {
    const doc = panel.ownerDocument, handlers = [];
    const get = (name) => panel.querySelector(`[data-alpha-${name}]`);
    const controls = Object.fromEntries(['play', 'mute', 'seek', 'time'].map((name) => [name, get(name)]));
    const selector = panel.querySelector('.alpha-preview-selector'), fullscreen = get('fullscreen');
    let buffering = false, destroyed = false, frame = null;
    if (selector) selector.hidden = true;
    if (fullscreen) { fullscreen.hidden = false; transportIcon(fullscreen, 'fullscreen', 'Full screen'); }
    video.controls = false; video.preload = 'auto'; panel.hidden = false;
    const on = (target, event, action) => { target.addEventListener(event, action); handlers.push(() => target.removeEventListener(event, action)); };
    const bounds = () => ({ start: timeline ? Number(timeline.start()) || 0 : 0,
      duration: timeline ? Number(timeline.duration()) || 0 : Number.isFinite(video.duration) ? video.duration : 0 });
    const valid = () => !destroyed && (!timeline?.valid || timeline.valid());
    const changed = () => {
      if (!valid()) return;
      const { start, duration } = bounds();
      if (timeline && duration && !video.seeking) {
        if (video.currentTime < start) video.currentTime = start;
        else if (video.currentTime >= start + duration && !video.paused) video.currentTime = start;
        else if (video.currentTime > start + duration) video.currentTime = start + duration;
      }
      renderTransport(controls, { sourceAvailable: !video.error, paused: video.paused,
        muted: video.muted, buffering: buffering && !video.paused,
        time: Math.max(0, Math.min(duration, (Number(video.currentTime) || 0) - start)), duration });
    };
    const cancelFrame = () => { if (frame !== null) video.cancelVideoFrameCallback?.(frame); frame = null; };
    const watchTrim = () => {
      if (!timeline || !valid() || video.paused || frame !== null || !video.requestVideoFrameCallback) return;
      frame = video.requestVideoFrameCallback(() => { frame = null; changed(); watchTrim(); });
    };
    for (const event of ['play', 'pause', 'timeupdate', 'durationchange', 'volumechange', 'ended', 'loadedmetadata']) on(video, event, changed);
    for (const event of ['waiting', 'stalled']) on(video, event, () => { buffering = true; changed(); });
    for (const event of ['playing', 'canplay', 'seeked']) on(video, event, () => { buffering = false; changed(); });
    on(video, 'play', watchTrim); on(video, 'pause', cancelFrame);
    if (timeline) on(video, 'ended', () => { if (valid()) { video.currentTime = bounds().start; Promise.resolve(video.play()).catch(() => {}); } });
    on(video, 'error', () => { if (!valid()) return; changed(); onError(new Error('This video could not be played. Try reopening it.')); });
    on(controls.play, 'click', () => {
      if (!valid()) return;
      if (!video.paused) video.pause();
      else Promise.resolve(video.play()).catch((error) => { if (valid() && error.name !== 'AbortError') onError(error); });
    });
    on(controls.mute, 'click', () => { video.muted = !video.muted; });
    on(controls.seek, 'input', () => { if (!valid()) return; const { start, duration } = bounds(); video.currentTime = start + Math.max(0, Math.min(duration, Number(controls.seek.value) || 0)); changed(); });
    if (fullscreen) {
      const target = timeline ? panel.parentElement : video;
      fullscreen.hidden = !target?.requestFullscreen && (timeline || !video.webkitEnterFullscreen);
      on(fullscreen, 'click', () => {
        video.controls = !timeline;
        try {
          const request = target?.requestFullscreen ? target.requestFullscreen() : video.webkitEnterFullscreen();
          Promise.resolve(request).catch((error) => { video.controls = false; onError(error); });
        } catch (error) { video.controls = false; onError(error); }
      });
      on(doc, 'fullscreenchange', () => { video.controls = !timeline && doc.fullscreenElement === video; });
      on(video, 'webkitendfullscreen', () => { video.controls = false; });
    }
    changed(); watchTrim();
    return { destroy() { destroyed = true; cancelFrame(); handlers.forEach((remove) => remove()); panel.hidden = true; video.controls = true; if (selector) selector.hidden = false; } };
  }
  const isMatte = (video) => video?.info?.alphaMatte === true || video?.info?.processed === 'alpha';
  function pair(item, selected) {
    const videos = item?.videos || [];
    const matte = isMatte(selected) ? selected : videos.find((candidate) => isMatte(candidate)
      && (candidate.id === selected?.info?.alphaMatteId || candidate.info.parentVideoId === selected?.id));
    if (!matte) return null;
    const source = !isMatte(selected) && selected?.info?.processed !== 'alpha-export' ? selected
      : videos.find((candidate) => candidate.id === (selected?.info?.processed === 'alpha-export' ? selected.info.sourceVideoId || selected.info.parentVideoId : matte.info.parentVideoId));
    return source?.file && !isMatte(source) && source.info?.processed !== 'alpha-export' ? { source, matte } : null;
  }
  function blendPixels(source, matte, width, background) {
    for (let offset = 0; offset < source.length; offset += 4) {
      const alpha = matte[offset] / 255;
      const pixel = offset / 4, x = pixel % width, y = Math.floor(pixel / width);
      const value = background === 'white' ? 255 : background === 'black' ? 0 : ((Math.floor(x / 16) + Math.floor(y / 16)) % 2 ? 90 : 130);
      for (let channel = 0; channel < 3; channel++) source[offset + channel] = source[offset + channel] * alpha + value * (1 - alpha);
      source[offset + 3] = 255;
    }
    return source;
  }
  function imageDimensions(image) {
    return { width: Number(image.videoWidth || image.displayWidth || image.width) || 0,
      height: Number(image.videoHeight || image.displayHeight || image.height) || 0 };
  }
  function snapshotFrame(video, doc, maximumEdge = 1280) {
    const size = imageDimensions(video), scale = Math.min(1, maximumEdge / Math.max(size.width, size.height));
    if (!size.width || !size.height) throw new Error('The video frame is not available yet.');
    const image = doc.createElement('canvas');
    image.width = Math.max(1, Math.round(size.width * scale)); image.height = Math.max(1, Math.round(size.height * scale));
    const context = image.getContext('2d', { alpha: false });
    if (!context) throw new Error('The video preview could not capture a frame.');
    context.drawImage(video, 0, 0, image.width, image.height);
    let closed = false;
    return { image, close() { if (!closed) { closed = true; image.width = image.height = 1; } } };
  }
  function renderer(canvas, doc) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (gl) {
      const shaders = [], textures = [];
      function shader(type, code) {
        const value = gl.createShader(type); shaders.push(value); gl.shaderSource(value, code); gl.compileShader(value);
        if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) throw new Error('The transparent preview could not initialize.');
        return value;
      }
      const program = gl.createProgram(); let buffer;
      try {
      gl.attachShader(program, shader(gl.VERTEX_SHADER, 'attribute vec2 position; varying vec2 uv; void main(){uv=(position+1.0)*0.5;gl_Position=vec4(position,0.0,1.0);}'));
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, 'precision mediump float; varying vec2 uv; uniform sampler2D source; uniform sampler2D mask; uniform int mode; void main(){float a=texture2D(mask,uv).r; vec3 rgb=texture2D(source,uv).rgb; float grid=mod(floor(gl_FragCoord.x/16.0)+floor(gl_FragCoord.y/16.0),2.0); vec3 bg=mode==1?vec3(0.0):mode==2?vec3(1.0):vec3(mix(130.0/255.0,90.0/255.0,grid)); gl_FragColor=vec4(mode==3?vec3(a):rgb*a+bg*(1.0-a),1.0);}'));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('The transparent preview could not initialize.');
      gl.useProgram(program);
      buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, 'position'); gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      for (let index = 0; index < 2; index++) {
        const texture = gl.createTexture(); textures.push(texture); gl.activeTexture(gl.TEXTURE0 + index); gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.uniform1i(gl.getUniformLocation(program, index ? 'mask' : 'source'), index);
      }
      return {
        draw(source, matte, mode) {
          const size = imageDimensions(source), scale = Math.min(1, 1280 / Math.max(size.width, size.height));
          const width = Math.max(1, Math.round(size.width * scale)), height = Math.max(1, Math.round(size.height * scale));
          if (canvas.width !== width) canvas.width = width; if (canvas.height !== height) canvas.height = height;
          gl.viewport(0, 0, canvas.width, canvas.height); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          [source, matte].forEach((video, index) => { gl.activeTexture(gl.TEXTURE0 + index); gl.bindTexture(gl.TEXTURE_2D, textures[index]); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video); });
          gl.uniform1i(gl.getUniformLocation(program, 'mode'), mode === 'black' ? 1 : mode === 'white' ? 2 : mode === 'matte' ? 3 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
        destroy() { textures.forEach((value) => gl.deleteTexture(value)); shaders.forEach((value) => gl.deleteShader(value)); gl.deleteBuffer(buffer); gl.deleteProgram(program); },
      };
      } catch (error) {
        textures.forEach((value) => gl.deleteTexture(value)); shaders.forEach((value) => gl.deleteShader(value));
        if (buffer) gl.deleteBuffer(buffer); gl.deleteProgram(program); throw error;
      }
    }
    const context = canvas.getContext('2d'), maskCanvas = doc.createElement('canvas'), mask = maskCanvas.getContext('2d', { willReadFrequently: true });
    if (!context || !mask) throw new Error('Transparent previews are unavailable in this browser.');
    return {
      draw(source, matte, mode) {
        const size = imageDimensions(source), scale = Math.min(1, 960 / Math.max(size.width, size.height));
        const width = Math.max(1, Math.round(size.width * scale)), height = Math.max(1, Math.round(size.height * scale));
        if (canvas.width !== width) canvas.width = width; if (maskCanvas.width !== width) maskCanvas.width = width;
        if (canvas.height !== height) canvas.height = height; if (maskCanvas.height !== height) maskCanvas.height = height;
        context.drawImage(mode === 'matte' ? matte : source, 0, 0, canvas.width, canvas.height);
        if (mode === 'matte') return;
        mask.drawImage(matte, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        blendPixels(pixels.data, mask.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, mode);
        context.putImageData(pixels, 0, 0);
      },
      destroy() { maskCanvas.width = maskCanvas.height = 1; },
    };
  }
  function createController({ video, matte, canvas, draw, captureFrame, destroyRenderer = () => {}, requestFrame, cancelFrame,
    now = () => performance.now(), onChange = () => {}, onError = () => {}, fps = 24, mode: initialMode = 'checker' }) {
    const rate = Math.max(1, Math.min(120, Number(fps) || 24)), tolerance = 0.5 / rate, cacheLimit = 4;
    const frameAware = [video, matte].every((target) => typeof target.requestVideoFrameCallback === 'function');
    const caches = new Map([[video, new Map()], [matte, new Map()]]), callbacks = new Map(), playRequests = new Map(), listeners = [];
    let mode = modes[initialMode] ? initialMode : 'checker', disposed = false, frame = null, available = true, sourceAvailable = true;
    let wantedPlaying = !video.paused, buffering = false, bufferTarget = null, sourceWaiting = false, epoch = 0;
    let lastPair = null, lastPaintKey = -1, lastPaintMode = null, lastSourceTime = null, lastHardSync = -Infinity;
    let seekingTarget = null, pendingMatteSeek = null;
    const indexFor = (time) => Math.round(time * rate);
    function on(target, event, action) { target.addEventListener(event, action); listeners.push(() => target.removeEventListener(event, action)); }
    const state = () => ({ mode, available, sourceAvailable, buffering, paused: !wantedPlaying, muted: video.muted,
      time: Number(video.currentTime) || 0, duration: Number.isFinite(video.duration) ? video.duration : 0,
      cachedFrames: [...caches.values()].reduce((sum, cache) => sum + cache.size, 0), presentedTime: lastPair?.source.time ?? null });
    function clearFrames() {
      caches.forEach((cache) => { cache.forEach((entry) => entry.snapshot.close()); cache.clear(); });
      lastPair = null; lastPaintKey = -1; lastPaintMode = null; lastSourceTime = null;
    }
    function stopWatchers() { epoch++; callbacks.forEach((id, target) => target.cancelVideoFrameCallback?.(id)); callbacks.clear(); }
    function trim(cache) {
      for (const [key, entry] of cache) {
        if (cache.size <= cacheLimit) break;
        if (key === lastPaintKey) continue;
        entry.snapshot.close(); cache.delete(key);
      }
    }
    function fail(error, source = false) {
      available = false; sourceAvailable = sourceAvailable && !source; mode = 'original'; buffering = false;
      pendingMatteSeek = null;
      stopWatchers(); clearFrames(); matte.pause();
      if (source) { wantedPlaying = false; video.pause(); }
      else if (wantedPlaying && video.paused) video.play().catch(() => {});
      paint(); onError(error);
    }
    function seekMatte(time) {
      if (!available) return;
      if (matte.seeking) { pendingMatteSeek = time; return; }
      pendingMatteSeek = null;
      lastHardSync = now();
      try { matte.currentTime = time; } catch { /* wait for metadata */ }
    }
    function playTarget(target) {
      if (disposed || !wantedPlaying) return Promise.resolve();
      if (playRequests.has(target)) return playRequests.get(target);
      let request;
      try { request = target.play(); } catch (error) { request = Promise.reject(error); }
      const pending = Promise.resolve(request).catch((error) => {
        if (disposed || error.name === 'AbortError') return;
        if (target === matte) fail(error);
        else { wantedPlaying = false; paint(); onError(error); }
      }).finally(() => {
        if (playRequests.get(target) === pending) playRequests.delete(target);
        if (!disposed && buffering && wantedPlaying) resumeBuffered();
      });
      playRequests.set(target, pending);
      return pending;
    }
    function resumeBuffered() {
      if (!buffering || !wantedPlaying || !lastPair || bufferTarget === null || lastPaintKey < bufferTarget
        || Math.abs(video.currentTime - lastPair.source.time) > 1 / rate + .002
        || video.seeking || video.readyState < 2 || playRequests.has(video)) return;
      buffering = false; bufferTarget = null;
      playTarget(video);
    }
    function paint(force = false) {
      if (disposed) return;
      if (mode !== 'original' && available && sourceAvailable) {
        const sourceCache = caches.get(video), maskCache = caches.get(matte), clockKey = indexFor(video.currentTime);
        let next = null;
        sourceCache.forEach((source, key) => {
          const mask = maskCache.get(key);
          if (mask && key <= clockKey + 1 && key >= lastPaintKey && Math.abs(source.time - mask.time) <= tolerance && (!next || key > next.key)) next = { key, source, mask };
        });
        if (next && (force || next.key !== lastPaintKey || mode !== lastPaintMode)) {
          try {
            draw(next.source.snapshot.image, next.mask.snapshot.image, mode);
            lastPair = next; lastPaintKey = next.key; lastPaintMode = mode;
            caches.forEach((cache) => { for (const [key, entry] of cache) if (key < lastPaintKey) { entry.snapshot.close(); cache.delete(key); } });
          } catch (error) { fail(error); return; }
        }
        resumeBuffered();
      }
      // Callback order may differ for the two decoders. Keep the last complete
      // composite visible; never flash the unmasked video between matching pairs.
      const showCanvas = mode !== 'original' && available && sourceAvailable;
      canvas.hidden = !showCanvas; video.classList.toggle('alpha-source-hidden', showCanvas);
      onChange(state());
    }
    function record(target, time) {
      if (disposed || mode === 'original' || !available || target.readyState < 2 || target.seeking || !Number.isFinite(time)) return;
      if (seekingTarget !== null && Math.abs(time - seekingTarget) > 3 / rate) return;
      if (target === video && lastSourceTime !== null && time < lastSourceTime - tolerance) {
        if (video.currentTime >= lastSourceTime - tolerance) return; // late pre-pause callback, not a loop
        clearFrames(); seekMatte(time); // loop boundary, not a new unrelated frame pair
      }
      if (target === video) lastSourceTime = time;
      const key = indexFor(time), cache = caches.get(target);
      if (!cache.has(key)) {
        try { cache.set(key, { time, snapshot: captureFrame(target) }); trim(cache); }
        catch (error) { fail(error); return; }
      }
      if (seekingTarget !== null && caches.get(video).has(key) && caches.get(matte).has(key)) seekingTarget = null;
      paint();
    }
    function watch(target) {
      if (disposed || mode === 'original' || !available || !frameAware) return;
      const token = epoch;
      callbacks.set(target, target.requestVideoFrameCallback((_time, metadata) => {
        if (disposed || token !== epoch) return;
        callbacks.delete(target);
        record(target, metadata.mediaTime); watch(target);
      }));
    }
    function startWatchers() { if (frameAware && callbacks.size === 0) { watch(video); watch(matte); } }
    function sync() {
      if (disposed || mode === 'original' || !available) return;
      const drift = Number(video.currentTime) - Number(matte.currentTime), baseRate = Number(video.playbackRate) || 1;
      // Small clock differences are normal. Adjust pace without flushing the
      // decoder; seek only for a large jump, with a cooldown between attempts.
      const correction = Math.abs(drift) <= tolerance ? 1 : Math.max(.96, Math.min(1.04, 1 + drift * .15));
      matte.playbackRate = baseRate * correction;
      if (Math.abs(drift) > Math.max(.5, 8 / rate) && now() - lastHardSync >= 1000) seekMatte(video.currentTime);
      if (buffering && bufferTarget !== null) {
        if (!caches.get(matte).has(bufferTarget) && !matte.seeking && now() - lastHardSync >= 500) {
          matte.pause(); seekMatte((bufferTarget + .25) / rate);
        }
      } else if (wantedPlaying && !sourceWaiting && !matte.seeking && matte.readyState >= 2 && matte.paused) {
        playTarget(matte); // recover an intentionally aborted play after loading/seeking
      }
    }
    function checkBuffering() {
      if (mode === 'original' || !wantedPlaying || !available || buffering || video.seeking) return;
      const lag = lastPair ? video.currentTime - lastPair.source.time : video.currentTime;
      if (lag > Math.max(.2, 5 / rate)) {
        buffering = true;
        bufferTarget = Math.floor(video.currentTime * rate + 1e-5);
        video.pause(); // one audio clock: a genuine matte stall pauses audio too
        if (buffering) { matte.pause(); seekMatte((bufferTarget + .25) / rate); }
      }
    }
    function tick() {
      frame = null; if (disposed) return;
      if (!frameAware && mode !== 'original') {
        record(video, Math.floor(video.currentTime * rate + 1e-5) / rate);
        record(matte, Math.floor(matte.currentTime * rate + 1e-5) / rate);
      }
      sync(); checkBuffering(); paint();
      if (wantedPlaying && sourceAvailable) frame = requestFrame(tick);
    }
    function startTick() { if (frame === null && wantedPlaying) frame = requestFrame(tick); }
    function playMatte() {
      if (mode !== 'original' && available && wantedPlaying && !buffering && !sourceWaiting && !matte.seeking) {
        startWatchers(); sync();
        if (matte.paused) playTarget(matte);
      }
      startTick();
    }
    function pause() {
      if (!video.paused) return; // ignore a queued pause event after buffered playback resumed
      if (!buffering) { wantedPlaying = false; matte.pause(); if (frame !== null) cancelFrame(frame); frame = null; }
      else capturePaused(video);
      paint();
    }
    function capturePaused(target) {
      if (target.paused && !target.seeking && target.readyState >= 2) record(target, Math.floor(target.currentTime * rate + 1e-5) / rate);
    }
    function resetForSeek() {
      stopWatchers(); clearFrames(); seekingTarget = Number(video.currentTime) || 0;
      buffering = wantedPlaying && video.paused; bufferTarget = buffering ? Math.floor(seekingTarget * rate + 1e-5) : null;
      matte.pause(); seekMatte(seekingTarget); startWatchers(); capturePaused(video); paint();
    }
    function setMode(value) {
      if (disposed || !modes[value] || (!available && value !== 'original')) return;
      const previous = mode; mode = value;
      if (value === 'original') {
        pendingMatteSeek = null;
        stopWatchers(); clearFrames(); matte.pause();
        if (buffering && wantedPlaying) { buffering = false; playTarget(video); }
      } else if (previous === 'original') { resetForSeek(); playMatte(); }
      paint();
    }
    on(video, 'play', () => { wantedPlaying = true; playMatte(); });
    on(video, 'playing', () => { sourceWaiting = false; playMatte(); }); on(video, 'pause', pause);
    on(video, 'waiting', () => { sourceWaiting = true; if (!buffering) matte.pause(); });
    on(video, 'seeking', resetForSeek);
    on(video, 'seeked', () => { capturePaused(video); paint(); if (wantedPlaying) playMatte(); });
    on(video, 'ratechange', sync); on(video, 'volumechange', paint); on(video, 'timeupdate', () => { checkBuffering(); paint(); });
    on(video, 'loadedmetadata', () => { if (mode !== 'original') seekMatte(video.currentTime); paint(); });
    on(video, 'loadeddata', () => { capturePaused(video); paint(); });
    on(matte, 'loadeddata', () => { capturePaused(matte); if (wantedPlaying) playMatte(); });
    on(matte, 'seeked', () => {
      const target = pendingMatteSeek; pendingMatteSeek = null;
      if (target !== null && mode !== 'original' && available
        && Math.floor(matte.currentTime * rate + 1e-5) !== Math.floor(target * rate + 1e-5)) {
        seekMatte(target); return;
      }
      capturePaused(matte); paint();
    });
    on(video, 'ended', () => { wantedPlaying = false; buffering = false; pause(); });
    on(matte, 'error', () => fail(new Error('The alpha matte could not be loaded. Showing the original video.')));
    on(video, 'error', () => fail(new Error('The original video could not be loaded. The paired alpha preview is unavailable.'), true));
    matte.muted = true; matte.loop = video.loop; video.controls = false; startWatchers();
    if (mode !== 'original') { capturePaused(video); capturePaused(matte); }
    paint(); if (wantedPlaying) playMatte();
    return { setMode, state, redraw() { paint(true); },
      seek(time) { video.currentTime = Math.max(0, Math.min(Number(video.duration) || 0, Number(time) || 0)); resetForSeek(); if (wantedPlaying) playMatte(); },
      togglePlay() {
        if (!sourceAvailable) return;
        if (wantedPlaying) { wantedPlaying = false; buffering = false; video.pause(); pause(); return; }
        wantedPlaying = true; return playTarget(video);
      },
      toggleMute() { video.muted = !video.muted; },
      destroy() {
        if (disposed) return; disposed = true;
        pendingMatteSeek = null;
        if (frame !== null) cancelFrame(frame); frame = null; listeners.forEach((remove) => remove());
        stopWatchers(); clearFrames(); matte.pause(); matte.removeAttribute('src'); matte.load(); destroyRenderer(); canvas.hidden = true;
        video.controls = true; video.classList.remove('alpha-source-hidden');
      },
    };
  }
  function mount({ video, canvas, panel, sourceUrl, matteUrl, fps = 24, mode = 'checker', onError = () => {} }) {
    const doc = panel.ownerDocument, win = doc.defaultView, matte = doc.createElement('video');
    matte.preload = 'auto'; matte.playsInline = true; matte.muted = true; matte.src = matteUrl;
    video.preload = 'auto';
    const selector = panel.querySelector('.alpha-preview-selector'); if (selector) selector.hidden = false;
    const fullscreen = panel.querySelector('[data-alpha-fullscreen]'); if (fullscreen) fullscreen.hidden = true;
    let painter;
    try { painter = renderer(canvas, doc); }
    catch (error) { matte.pause(); matte.removeAttribute('src'); matte.load(); throw error; }
    const controls = (name) => panel.querySelector(`[data-alpha-${name}]`);
    const select = controls('select'), menu = controls('menu'), play = controls('play'), mute = controls('mute'), seek = controls('seek'), time = controls('time');
    let controller, modeSelected = mode;
    const handlers = [];
    const on = (target, event, action) => { target.addEventListener(event, action); handlers.push(() => target.removeEventListener(event, action)); };
    const close = (focus = false) => { menu.hidden = true; select.setAttribute('aria-expanded', 'false'); if (focus) select.focus(); };
    const choices = [...menu.querySelectorAll('[data-alpha-mode]')];
    function open() { menu.hidden = false; select.setAttribute('aria-expanded', 'true'); (choices.find((node) => node.dataset.alphaMode === modeSelected) || choices[0])?.focus(); }
    function changed(value) {
      modeSelected = value.mode; select.textContent = modes[value.mode];
      choices.forEach((choice) => { choice.setAttribute('aria-checked', String(choice.dataset.alphaMode === value.mode)); choice.disabled = !value.available && choice.dataset.alphaMode !== 'original'; });
      renderTransport({ play, mute, seek, time }, value);
    }
    if (video.getAttribute('src') !== sourceUrl) { video.src = sourceUrl; video.load(); }
    const snapshotEdge = win.matchMedia?.('(max-width: 640px)').matches ? 960 : 1280;
    controller = createController({ video, matte, canvas, fps, mode, draw: painter.draw,
      captureFrame: (target) => snapshotFrame(target, doc, snapshotEdge), destroyRenderer: painter.destroy,
      requestFrame: (callback) => win.requestAnimationFrame(callback), cancelFrame: (id) => win.cancelAnimationFrame(id), onChange: changed, onError });
    panel.hidden = false;
    on(select, 'click', () => menu.hidden ? open() : close());
    on(select, 'keydown', (event) => { if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); } });
    choices.forEach((choice, index) => {
      on(choice, 'click', () => { controller.setMode(choice.dataset.alphaMode); close(true); });
      on(choice, 'keydown', (event) => {
        const key = event.key;
        if (key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
          event.preventDefault(); choices[key === 'Home' ? 0 : key === 'End' ? choices.length - 1 : (index + (key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length].focus();
        } else if (key === 'Tab') close();
      });
    });
    on(doc, 'pointerdown', (event) => { if (!panel.contains(event.target)) close(); });
    on(play, 'click', () => { Promise.resolve(controller.togglePlay()).catch(onError); });
    on(mute, 'click', () => controller.toggleMute()); on(seek, 'input', () => controller.seek(seek.value));
    // A paused WebGL canvas can lose its displayed surface during responsive
    // layout or background/foreground transitions. Repaint the retained exact
    // frame pair once; do not restart playback or seek either decoder.
    let redrawFrame = null, destroyed = false;
    const redraw = () => {
      if (destroyed || redrawFrame !== null) return;
      redrawFrame = win.requestAnimationFrame(() => { redrawFrame = null; if (!destroyed) controller.redraw(); });
    };
    if (win.addEventListener) { on(win, 'resize', redraw); on(win, 'pageshow', redraw); }
    on(doc, 'visibilitychange', () => { if (!doc.hidden) redraw(); });
    const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(redraw) : null;
    observer?.observe(canvas);
    return { ...controller, destroy() {
      destroyed = true; observer?.disconnect();
      if (redrawFrame !== null) win.cancelAnimationFrame(redrawFrame);
      redrawFrame = null; close(); handlers.forEach((remove) => remove()); controller.destroy(); panel.hidden = true;
    } };
  }
  return { modes, pair, blendPixels, imageDimensions, snapshotFrame, createController, mount, mountVideo, renderTransport };
});
