import type { CaptionEvent } from '@/features/new-recording/ui/captionLines';

/** The parts of a browser WebSocket used here. */
export interface LinkSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: ArrayBufferView | string): void;
  close(): void;
  onmessage: ((event: { data: any }) => void) | null;
  onclose: ((event: any) => void) | null;
}

export type LinkStatus = 'starting' | 'live' | 'reconnecting' | 'stopped';

const OPEN = 1;
const PACKET_MS = 100;
const READY_TIMEOUT_MS = 60_000;
const DONE_TIMEOUT_MS = 4000;
const RETRY_MS = 3000;
// Audio waiting for the models. Older audio is dropped from captions, never from the recording.
const MAX_WAITING = 600;
const MAX_BUFFERED = 64_000 * 10;

/**
 * Sends 100 ms packets to the caption service for a whole interview. Reconnects by itself, and
 * keeps caption ids and times continuous across connections.
 */
export class CaptionLink {
  private socket: LinkSocket | null = null;
  private ready = false;
  private waiting: Int16Array[] = [];
  /** Packets received since the interview started. */
  private received = 0;
  /** Where the current connection started. */
  private base = 0;
  private idBase = 0;
  private nextId = 0;
  private stopping: (() => void) | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly open: () => LinkSocket,
    private readonly onEvent: (event: CaptionEvent) => void,
    private readonly onStatus: (status: LinkStatus, translated: boolean) => void,
  ) {
    onStatus('starting', false);
    this.connect();
  }

  push(packet: Int16Array) {
    if (this.stopped || this.stopping) return;
    this.received += 1;
    if (!this.ready) {
      this.waiting.push(packet);
      if (this.waiting.length > MAX_WAITING) this.waiting.shift();
    } else if (this.socket!.readyState !== OPEN || this.socket!.bufferedAmount > MAX_BUFFERED) {
      this.waiting.push(packet);
      this.lost();
    } else {
      this.socket!.send(packet);
    }
  }

  /** Waits briefly for the last captions. */
  async stop() {
    if (this.stopped) return;
    if (this.ready && this.socket!.readyState === OPEN) {
      await new Promise<void>((resolve) => {
        this.stopping = resolve;
        this.socket!.send('stop');
        this.timer = setTimeout(resolve, DONE_TIMEOUT_MS);
      });
    }
    this.dispose();
  }

  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    this.detach();
    this.waiting = [];
    this.onStatus('stopped', false);
  }

  private detach() {
    clearTimeout(this.timer);
    this.ready = false;
    if (this.socket) {
      this.socket.onmessage = null;
      this.socket.onclose = null;
      this.socket.close();
    }
    this.socket = null;
  }

  private lost() {
    if (this.stopping) return this.stopping();
    if (this.stopped) return;
    this.detach();
    this.onStatus('reconnecting', false);
    // The runtime also refuses a new session until the previous one has released its models.
    this.timer = setTimeout(() => this.connect(), RETRY_MS);
  }

  private connect() {
    const socket = this.open();
    this.socket = socket;
    this.timer = setTimeout(() => this.lost(), READY_TIMEOUT_MS);
    socket.onclose = () => this.lost();
    socket.onmessage = ({ data }) => {
      const event = JSON.parse(String(data));
      if (event.type === 'ready') {
        clearTimeout(this.timer);
        this.base = (this.received - this.waiting.length) * PACKET_MS;
        this.idBase = this.nextId;
        this.ready = true;
        for (const packet of this.waiting.splice(0)) socket.send(packet);
        this.onStatus('live', !!event.target);
      } else if (event.type === 'done') {
        this.stopping?.();
      } else {
        const id = event.id + this.idBase;
        this.nextId = Math.max(this.nextId, id + 1);
        this.onEvent({ ...event, id, endMs: event.endMs + this.base });
      }
    };
  }
}
