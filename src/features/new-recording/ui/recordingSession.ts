export type CaptureState = {
  screen: 'requesting' | 'awake' | 'unavailable';
  interrupted: boolean;
  gap: boolean;
};

// Visibility is not evidence that capture stopped. Keep the recorder running
// and use track events to distinguish an interruption from a hidden page.
export function monitorRecording(
  recorder: MediaRecorder,
  update: (state: CaptureState) => void,
  elapsed: (seconds: number) => void,
) {
  const track = recorder.stream.getAudioTracks()[0];
  const abort = new AbortController();
  const options = { signal: abort.signal };
  let lock: WakeLockSentinel | undefined;
  let pending = false;
  let screen: CaptureState['screen'] = 'requesting';
  let gap = false;
  let interrupted = false;
  let pausedAt = 0;
  const started = Date.now();
  let pausedMs = 0;
  const publish = () => update({ screen, interrupted, gap });
  const tick = () => elapsed(Math.max(0, Math.floor(((pausedAt || Date.now()) - started - pausedMs) / 1000)));

  async function acquire() {
    if (abort.signal.aborted || document.hidden || pending || (lock && !lock.released)) return;
    pending = true;
    try {
      const next = await navigator.wakeLock.request('screen');
      if (abort.signal.aborted || document.hidden) {
        await next.release();
        return;
      }
      lock = next;
      screen = 'awake';
      next.addEventListener('release', () => {
        if (lock !== next) return;
        lock = undefined;
        screen = 'unavailable';
        publish();
      }, options);
    } catch {
      screen = 'unavailable';
    } finally {
      pending = false;
      if (!abort.signal.aborted) publish();
    }
  }

  function inspect() {
    if (recorder.state === 'inactive') return;
    if (track.readyState === 'ended') {
      recorder.stop();
      return;
    }
    interrupted = track.muted || recorder.state === 'paused';
    if (interrupted) {
      gap = true;
      pausedAt ||= Date.now();
    } else if (pausedAt) {
      pausedMs += Date.now() - pausedAt;
      pausedAt = 0;
    }
    tick();
    publish();
  }

  function visibility() {
    if (recorder.state === 'inactive') return;
    if (document.hidden) {
      // Safari may suspend the document before the next periodic chunk.
      try { recorder.requestData(); } catch { /* Regular chunks remain available. */ }
      return;
    }
    void acquire();
    if (recorder.state === 'paused' && !track.muted) {
      try { recorder.resume(); } catch { /* Show the interruption instead. */ }
    }
    inspect();
  }

  document.addEventListener('visibilitychange', visibility, options);
  window.addEventListener('pageshow', visibility, options);
  track.addEventListener('mute', inspect, options);
  track.addEventListener('unmute', visibility, options);
  track.addEventListener('ended', inspect, options);
  recorder.addEventListener('pause', inspect, options);
  recorder.addEventListener('resume', inspect, options);
  const timer = window.setInterval(tick, 1000);
  visibility();
  return {
    retry: visibility,
    close() {
      abort.abort();
      window.clearInterval(timer);
      if (lock && !lock.released) void lock.release().catch(() => {});
    },
  };
}
