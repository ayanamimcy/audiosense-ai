import { useCallback, useEffect, useRef, useState } from 'react';
import { languageLabel } from '@/shared/lib/constants';
import { updateLines, type CaptionLine, type CaptionEvent } from './captionLines';

type Capture = { stop: () => Promise<void>; dispose: () => void };

export function useLiveCaptions(language: string, translateTo: string) {
  const target = translateTo === 'off' || translateTo === language ? '' : translateTo;
  const source = language === 'auto' ? 'Japanese / English' : languageLabel(language);
  const active = useRef<Capture | null>(null);
  const [lines, setLines] = useState<CaptionLine[]>([]);
  const [activeTarget, setActiveTarget] = useState('');
  const [status, setStatus] = useState('');
  const dispose = useCallback(() => {
    active.current?.dispose();
    active.current = null;
  }, []);
  useEffect(() => dispose, [dispose]);

  function start(stream: MediaStream, offset = 0, started = Date.now()) {
    dispose();
    if (!offset) {
      setLines([]);
      setActiveTarget('');
    }
    setStatus('Starting live captions…');
    const unavailable = 'Live captions unavailable. Recording continues.';
    let context: AudioContext;
    try {
      context = new AudioContext({ sampleRate: 16000 });
    } catch {
      setStatus(unavailable);
      return;
    }

    let socket: WebSocket | undefined;
    let node: AudioWorkletNode | undefined;
    let ready = false;
    let closed = false;
    let nextId = offset;
    const elapsed = Date.now() - started;
    function foreground() {
      if (document.hidden || !stream.active || finish) return;
      if (closed) {
        start(stream, Math.max(1, nextId), started);
      } else if (context.state !== 'running') {
        void context.resume().catch(fail);
      }
    }
    document.addEventListener('visibilitychange', foreground);
    const detach = () => document.removeEventListener('visibilitychange', foreground);
    let finish: (() => void) | undefined;
    // Audio recorded before the runtime is ready (64 ms per packet). A cold runtime
    // can take tens of seconds, so allow a minute and send the backlog in one burst.
    const pending: Array<ArrayBuffer | string> = [];
    const MAX_PENDING = 940;
    let timeout = window.setTimeout(fail, 60000);

    function close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(timeout);
      pending.length = 0;
      node?.disconnect();
      socket?.close();
      if (context.state !== 'closed') void context.close();
      finish?.();
    }

    function fail() {
      if (closed) return;
      setStatus(unavailable);
      close();
    }

    function send(packet: ArrayBuffer | string) {
      if (closed) return;
      if (!ready) {
        if (pending.length >= MAX_PENDING) return fail();
        pending.push(packet);
        return;
      }
      if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 320000) return fail();
      socket.send(packet);
    }

    function flushPending() {
      // bufferedAmount grows with every queued packet, so the live limit would reject the backlog.
      if (socket?.readyState !== WebSocket.OPEN) return fail();
      for (const packet of pending.splice(0)) socket.send(packet);
    }

    active.current = {
      async stop() {
        detach();
        if (closed) return;
        if (!node || !ready) return close();
        setStatus('Finishing captions…');
        const done = new Promise<void>(resolve => { finish = resolve; });
        node.port.postMessage('flush');
        window.clearTimeout(timeout);
        timeout = window.setTimeout(close, target ? 4000 : 1500);
        await done;
      },
      dispose() { detach(); close(); },
    };

    async function connect() {
      const url = new URL('/api/captions', window.location.href);
      url.searchParams.set('language', language);
      if (target) url.searchParams.set('target', target);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.onclose = fail;
      socket.onerror = fail;
      socket.onmessage = ({ data }) => {
        if (closed) return;
        try {
          const event = JSON.parse(data) as CaptionEvent | { type: 'ready'; target?: string } | { type: 'done' };
          if (event.type === 'ready') {
            ready = true;
            window.clearTimeout(timeout);
            setActiveTarget(event.target === target ? target : '');
            setStatus(target && event.target !== target ? 'Translation unavailable · Original captions only'
              : target ? `${source} → ${languageLabel(target)}` : `Listening · ${source}`);
            flushPending();
          } else if (event.type === 'done') {
            close();
          } else {
            const shifted = { ...event, id: event.id + offset, endMs: event.endMs + elapsed };
            nextId = Math.max(nextId, shifted.id + 1);
            setLines(previous => updateLines(previous, shifted));
          }
        } catch {
          fail();
        }
      };
      await context.resume();
      await context.audioWorklet.addModule('/caption-pcm.js');
      if (closed) return;
      node = new AudioWorkletNode(context, 'caption-pcm');
      node.onprocessorerror = fail;
      node.port.onmessage = ({ data }) => send(data);
      context.createMediaStreamSource(stream).connect(node);
      node.connect(context.destination);
    }
    void connect().catch(fail);
  }

  return { start, stop: () => active.current?.stop(), dispose, lines, status, target: activeTarget };
}
