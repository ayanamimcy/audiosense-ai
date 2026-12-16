/** The parts of a WebSocket used here; satisfied by browsers and by the `ws` package. */
export interface CaptionSocket {
  readyState: number;
  send(data: ArrayBufferView | string): void;
  close(): void;
  onmessage: ((event: { data: any }) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
}

const RATE = 16000;
const PACKET = 1600; // 100 ms
const READY_TIMEOUT_MS = 60_000;
const DONE_TIMEOUT_MS = 10_000;

/**
 * Streams 16 kHz mono PCM16 to /api/captions at wall-clock speed, with no recording or upload.
 * `onStart` runs when audio time zero begins; event times are relative to it.
 */
export function replayCaptions(
  socket: CaptionSocket,
  pcm: Int16Array,
  handlers: { onStart: () => void; onEvent: (event: any, atMs: number) => void },
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    let offset = 0;
    let started = 0;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      socket.onclose = null;
      socket.onerror = () => {};
      socket.close();
      if (error) reject(error); else resolve();
    };
    const aborted = () => finish(new Error('Replay stopped.'));
    const pump = () => {
      // Catch up after a late timer instead of drifting behind the clock.
      while (offset < pcm.length && started + ((offset + PACKET) / RATE) * 1000 <= performance.now()) {
        socket.send(pcm.slice(offset, offset + PACKET));
        offset += PACKET;
      }
      if (offset < pcm.length) {
        timer = setTimeout(pump, Math.max(1, started + ((offset + PACKET) / RATE) * 1000 - performance.now()));
      } else {
        socket.send('stop');
        timer = setTimeout(() => finish(new Error('Captions did not finish.')), DONE_TIMEOUT_MS);
      }
    };
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted);
    timer = setTimeout(() => finish(new Error('Captions did not start.')), READY_TIMEOUT_MS);
    socket.onerror = () => finish(new Error('Caption connection failed.'));
    socket.onclose = (event) => finish(new Error(event?.code === 1013 ? 'Captions are in use.' : 'Captions closed early.'));
    socket.onmessage = ({ data }) => {
      const event = JSON.parse(String(data));
      if (event.type === 'ready') {
        clearTimeout(timer);
        started = performance.now();
        handlers.onStart();
        pump();
      } else if (event.type === 'done') {
        finish();
      } else {
        handlers.onEvent(event, performance.now() - started);
      }
    };
  });
}
