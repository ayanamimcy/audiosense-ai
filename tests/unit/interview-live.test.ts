import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { CaptionLink, type LinkSocket, type LinkStatus } from '../../src/features/interview-live/model/captionLink.js';
import { RecentTrack } from '../../src/features/interview-live/model/recentTrack.js';
import { conversation } from '../../src/features/interview-replay/model/answerDraft.js';

class FakeSocket implements LinkSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  closed = false;
  onmessage: LinkSocket['onmessage'] = null;
  onclose: LinkSocket['onclose'] = null;
  send(data: unknown) { this.sent.push(data); }
  close() { this.closed = true; }
  receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

let sockets: FakeSocket[] = [];
let events: any[] = [];
let statuses: LinkStatus[] = [];
const link = () => new CaptionLink(
  () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
  (event) => events.push(event), (status) => statuses.push(status),
);
const packet = (value = 0) => new Int16Array([value, value]);
const ready = { type: 'ready', target: 'zh' };
beforeEach(() => { sockets = []; events = []; statuses = []; mock.timers.enable({ apis: ['setTimeout'] }); });
afterEach(() => mock.timers.reset());

test('audio from before the models were ready is sent first, in order', () => {
  const captions = link();
  [1, 2].forEach((value) => captions.push(packet(value)));
  assert.equal(sockets[0].sent.length, 0);
  sockets[0].receive(ready);
  captions.push(packet(3));
  assert.deepEqual(sockets[0].sent, [packet(1), packet(2), packet(3)]);
  assert.deepEqual(statuses, ['starting', 'live']);
  captions.dispose();
});

test('a lost connection comes back with continuous times and unique ids', () => {
  const captions = link();
  sockets[0].receive(ready);
  for (let i = 0; i < 50; i += 1) captions.push(packet());
  sockets[0].receive({ type: 'final', id: 3, endMs: 4000, text: 'a', track: 'self' });
  sockets[0].onclose!({ code: 1006 });
  assert.equal(statuses.at(-1), 'reconnecting');
  for (let i = 0; i < 10; i += 1) captions.push(packet());
  mock.timers.tick(3000);
  assert.equal(sockets.length, 2);
  sockets[1].receive(ready);
  assert.equal(sockets[1].sent.length, 10);
  sockets[1].receive({ type: 'final', id: 0, endMs: 500, text: 'b', track: 'remote' });
  assert.deepEqual(events.map((event) => [event.id, event.endMs]), [[3, 4000], [4, 5500]]);
  captions.dispose();
});

test('a long outage drops the oldest audio and keeps the time right', () => {
  const captions = link();
  for (let i = 0; i < 700; i += 1) captions.push(packet(i));
  sockets[0].receive(ready);
  assert.equal(sockets[0].sent.length, 600);
  sockets[0].receive({ type: 'final', id: 0, endMs: 1000, text: 'a' });
  assert.equal(events[0].endMs, 11_000);
  captions.dispose();
});

test('a stalled connection is replaced, and no retry follows after stopping', async () => {
  const captions = link();
  sockets[0].receive(ready);
  sockets[0].bufferedAmount = 1e6;
  captions.push(packet(1));
  assert.ok(sockets[0].closed);
  captions.dispose();
  mock.timers.tick(60_000);
  assert.equal(sockets.length, 1);
  assert.equal(statuses.at(-1), 'stopped');
});

test('stopping waits for the last captions but not forever', async () => {
  for (const finish of [() => sockets.at(-1)!.receive({ type: 'done' }), () => mock.timers.tick(4000), () => sockets.at(-1)!.onclose!({})]) {
    const captions = link();
    const socket = sockets.at(-1)!;
    socket.receive(ready);
    const stopped = captions.stop();
    assert.equal(socket.sent.at(-1), 'stop');
    socket.receive({ type: 'final', id: 0, endMs: 100, text: '最後' });
    finish();
    await stopped;
    assert.equal(events.at(-1).text, '最後');
    assert.ok(socket.closed);
  }
});

test('only the chosen track is kept, oldest first', () => {
  const track = new RecentTrack(0, 1);
  track.push(new Int16Array([1, -1, 2, -2]));
  assert.deepEqual([...track.read()], [1, 2]);
  const long = new Int16Array(2 * 16_001);
  for (let i = 0; i < 16_001; i += 1) long.set([i, -5], i * 2);
  track.push(long);
  const kept = track.read();
  assert.deepEqual([kept.length, kept[0], kept.at(-1)], [16_000, 1, 16_000]);
});

test('conversation names the speakers in speaking order', () => {
  assert.equal(conversation([
    { type: 'final', endMs: 9000, text: 'はい', track: 'self' },
    { type: 'final', endMs: 4000, text: '質問です', track: 'remote' },
    { type: 'partial', endMs: 9500, text: '次', track: 'remote' },
  ]), '面接官: 質問です\n候補者: はい');
});
