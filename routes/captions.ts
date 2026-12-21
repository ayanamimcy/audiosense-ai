import { liveProfile } from '../database/repositories/interview-profiles.js';
import type { Server } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { getSessionCookieName, getSessionUser, readCookie } from '../lib/auth/auth.js';
import { ensureLocalAudioRuntime } from '../lib/audio-engine/local-runtime.js';
import { LANGUAGE_OPTIONS, translationTarget } from '../lib/shared/languages.js';
import config from '../lib/config.js';

const MAX_BUFFER = 32000 * 10;
// The browser sends up to 60 s of audio at once after a cold runtime becomes ready.
const MAX_UPSTREAM_BUFFER = 32000 * 70;

interface CaptionQuery { language: string; target: string; mode: string; tracks: string }

export function attachCaptionProxy(server: Server) {
  const gateway = new WebSocketServer({ noServer: true, maxPayload: 32000, perMessageDeflate: false });
  server.on('upgrade', async (req, socket, head) => {
    if (req.url?.split('?')[0] !== '/api/captions') return socket.destroy();
    const params = new URLSearchParams(req.url.slice('/api/captions'.length));
    const language = params.get('language') ?? 'auto';
    const target = params.get('target') ?? 'off';
    const mode = params.get('mode') ?? '';
    const tracks = params.get('tracks') ?? '';
    if ((mode || tracks) && !config.interview.replay) return socket.destroy();
    if (!LANGUAGE_OPTIONS.some(item => item.value === language) || translationTarget(target, '') !== target || !['', 'interview', 'answer'].includes(mode) || !['', '2'].includes(tracks)) {
      return socket.destroy();
    }
    socket.on('error', () => socket.destroy());
    try {
      const origin = new URL(req.headers.origin || '');
      if (!['https:', 'http:'].includes(origin.protocol) || origin.host !== req.headers.host) {
        return socket.destroy();
      }
      const session = await getSessionUser(readCookie(req.headers.cookie, getSessionCookieName()));
      if (!session || !config.localAudioEngine.enabled || socket.destroyed) return socket.destroy();
      if (params.has('sessionId') && !await liveProfile(session.user.id, {
        sessionId: params.get('sessionId')!, workspaceId: params.get('workspaceId')!,
        revision: params.get('revision')!, id: params.get('id')!,
      })) return socket.destroy();
      gateway.handleUpgrade(req, socket, head, (client) => {
        client.on('error', () => client.terminate());
        void relay(client, { language, target, mode, tracks }).catch(() => client.close(1011, 'Caption runtime unavailable'));
      });
    } catch {
      socket.destroy();
    }
  });
}

async function relay(client: WebSocket, { language, target, mode, tracks }: CaptionQuery) {
  const maxUpstream = MAX_UPSTREAM_BUFFER * (tracks ? 2 : 1);
  // Only the configured runtime receives microphone data. Never forward cookies.
  const url = new URL(config.localAudioEngine.baseUrl + '/ws/captions');
  url.searchParams.set('language', language);
  if (target !== 'off' && target !== language) url.searchParams.set('target', target);
  if (mode) url.searchParams.set('mode', mode);
  if (tracks) url.searchParams.set('tracks', tracks);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid runtime URL');
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    await ensureLocalAudioRuntime();
  }
  if (client.readyState !== WebSocket.OPEN) return;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const runtime = new WebSocket(url, { maxPayload: 65536, handshakeTimeout: 10000 });
  client.on('close', () => runtime.close());
  runtime.on('error', () => client.close(1011, 'Caption runtime unavailable'));
  runtime.on('close', (code) => client.close(code === 1013 ? 1013 : code === 1000 ? 1000 : 1011));
  runtime.on('message', (data) => {
    if (client.bufferedAmount > MAX_BUFFER) return client.close(1013);
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: false });
  });
  client.on('message', (data, binary) => {
    if (runtime.readyState !== WebSocket.OPEN || (!binary && data.toString() !== 'stop')) {
      return client.close(1008);
    }
    if (runtime.bufferedAmount > maxUpstream) return client.close(1013);
    runtime.send(data, { binary });
  });
}
