(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MixVideoSourceToggle = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const clamp = (value, maximum) => Math.max(0, Math.min(maximum, Number(value) || 0));
  function source(info, items, profileId) {
    const name = typeof info?.driveVideoName === 'string' ? info.driveVideoName : '';
    if (!name) return null;
    const token = /^native-video-([a-f0-9-]{16,64})--([a-f0-9-]{16,64})\.mp4$/.exec(name);
    let url = '/api/input?name=' + encodeURIComponent(name);
    if (token) {
      const item = (items || []).find(item => item.id === token[1] && item.profileId === profileId);
      const video = item?.videos?.find(video => video.id === token[2]);
      if (!video?.file || /[\\/]|\.\./.test(video.file)) return null;
      url = '/videos/' + encodeURIComponent(video.file);
    } else if (name.startsWith('native-video-')) return null;
    return { url, start: positive(info.driveStartSeconds), duration: positive(info.driveDurSeconds),
      resultDuration: positive(info.frames) / (positive(info.fps) || 24) };
  }
  // A single media element streams both sources. Never retain an authenticated
  // Blob, and never let a late metadata/play callback replace a newer viewer.
  function create({ video, resultUrl, motion, isCurrent = () => true, beforeSwitch = () => {}, ready = () => {}, changed = () => {}, onError = () => {} }) {
    let destroyed = false, generation = 0, input = false, loading = false, removers = [];
    let position = 0, playing = false, resultDuration = positive(video.duration) || motion.resultDuration;
    let expected = video.getAttribute('src') || resultUrl;
    const originalLoop = video.loop;
    const clear = () => { removers.splice(0).forEach(remove => remove()); };
    const owns = () => video.getAttribute('src') === expected;
    const current = () => !destroyed && isCurrent() && owns();
    const duration = () => {
      if (!input) return positive(video.duration) || resultDuration;
      const available = Math.max(0, (positive(video.duration) || motion.start) - motion.start);
      return Math.min(available, ...[resultDuration, motion.duration].filter(value => value > 0));
    };
    const timeline = { start: () => motion.start, duration, valid: () => validate() };
    function destroy(clearMedia = false) {
      if (destroyed) return;
      destroyed = true; generation++; clear();
      if (owns()) {
        video.pause(); video.loop = originalLoop;
        // Input can belong to a different private item. Drop its decoded frame
        // immediately when access changes, even if playback was paused.
        if (input || clearMedia) { video.removeAttribute('src'); video.load(); }
      }
    }
    function validate() { if (!current()) { destroy(true); return false; } return true; }
    function switchTo(next, recovery = false) {
      if (!validate()) return;
      if (!loading) {
        position = clamp(video.currentTime - (input ? motion.start : 0), duration());
        playing = !video.paused;
        if (!input) resultDuration = positive(video.duration) || resultDuration;
      }
      const ticket = ++generation;
      clear(); video.pause(); beforeSwitch(input);
      input = next; loading = true;
      video.loop = input ? false : originalLoop;
      expected = input ? motion.url : resultUrl;
      video.src = expected;
      const live = () => ticket === generation && validate();
      const on = (event, action) => { video.addEventListener(event, action); removers.push(() => video.removeEventListener(event, action)); };
      on('loadedmetadata', () => {
        if (!live() || !loading) return;
        // A queued metadata event for an earlier URL must not finalize this load.
        if (video.currentSrc && new URL(video.currentSrc, video.ownerDocument.baseURI).href !== new URL(expected, video.ownerDocument.baseURI).href) return;
        if (!duration()) { fail(); return; }
        loading = false;
        ready(input, input ? timeline : null);
        if (!live()) return;
        video.currentTime = (input ? motion.start : 0) + clamp(position, duration());
        changed({ input, loading });
        if (playing) Promise.resolve(video.play()).catch(error => { if (live() && error.name !== 'AbortError') onError(error); });
      });
      function fail() {
        if (!live() || !loading) return;
        onError(new Error(input ? 'The saved motion input is unavailable or its trim is outside the clip.' : 'The result video could not be played.'));
        if (input && !recovery) switchTo(false, true);
        else { loading = false; changed({ input, loading, error: true }); }
      }
      on('error', fail);
      changed({ input, loading }); video.load();
    }
    return { toggle() { switchTo(!input); }, validate, destroy, state: () => ({ input, loading, duration: duration() }) };
  }
  return { source, create };
});
