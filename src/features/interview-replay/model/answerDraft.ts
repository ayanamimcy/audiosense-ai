/** Everything behind the "draft an answer" button: audio window, requests, and reading the draft. */
const RATE = 16000;
const WINDOW_SECONDS = 30;
const MAX_CONTEXT_CHARS = 2500;

export interface DraftPoint {
  text: string;
  /** Card ids, or CONVERSATION. */
  sources: string[];
}

export interface Draft {
  /** missing: the material has no answer. unclear: the question could not be understood. */
  status: 'answer' | 'missing' | 'unclear' | 'manual';
  lead: string;
  leadSources?: string[];
  points: DraftPoint[];
}

export const CONVERSATION = '会話';

export interface AnswerView {
  phase: 'idle' | 'listening' | 'writing' | 'done' | 'failed';
  heard: string;
  candidates: string[];
  draft: Draft | null;
}

export const EMPTY_ANSWER: AnswerView = { phase: 'idle', heard: '', candidates: [], draft: null };

/** The last 30 seconds before `atMs`. */
export function recentAudio(pcm: Int16Array, atMs: number) {
  const end = Math.max(0, Math.min(pcm.length, Math.floor((atMs / 1000) * RATE)));
  return pcm.slice(Math.max(0, end - WINDOW_SECONDS * RATE), end);
}

const SPEAKERS = { remote: '面接官: ', self: '候補者: ' };

/** Final captions in speaking order. Captions from separate tracks name the speaker. */
export function conversation(lines: readonly { type: string; text: string; endMs?: number; track?: 'remote' | 'self' }[]) {
  return lines
    .filter((line) => line.type === 'final' && line.text)
    .sort((a, b) => (a.endMs ?? 0) - (b.endMs ?? 0))
    .map((line) => (line.track ? SPEAKERS[line.track] : '') + line.text)
    .join('\n').slice(-MAX_CONTEXT_CHARS);
}

/**
 * Reads a draft that may still be arriving. Sources that are neither a known card nor the
 * conversation are dropped, so an invented reference looks the same as a missing one.
 */
export function parseDraft(text: string, cardIds: ReadonlySet<string>): Draft | null {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const [, marker, rest] = lines[0].match(/^(資料なし|聞き取り不明)(?:です)?[：:。、\s]*(.*)$/) ?? [null, '', lines[0]];
  // Some models append plausible-looking bullets even after explicitly abstaining.
  if (marker) return { status: marker === '資料なし' ? 'missing' : 'unclear', lead: rest, points: [] };
  const sentences = lines.map((line) => {
    const sources: string[] = [];
    const text = line.replace(/^[・\-*•]\s*/, '').replace(/\s*[[［]([^\]］]*)(?:[\]］]|$)/g, (_, inside: string) => {
      sources.push(...inside.split(/[,、，\s]+/).filter((id) => id === CONVERSATION || cardIds.has(id)));
      return '';
    }).trim();
    return { text, sources: [...new Set(sources)] };
  });
  const [first, ...more] = sentences;
  return { status: 'answer', lead: first.text, ...(first.sources.length ? { leadSources: first.sources } : {}),
    points: more.filter(point => point.text) };
}

export function draftSources(draft: Draft) {
  return [...new Set([...(draft.leadSources ?? []), ...draft.points.flatMap(point => point.sources)])];
}

const MAX_CARDS = 5;

/** Search results first, then cards the draft relies on. Only appends, so titles never move while being read. */
export function relatedCards({ candidates, draft }: Pick<AnswerView, 'candidates' | 'draft'>) {
  const cited = draft ? draftSources(draft).filter(id => id !== CONVERSATION) : [];
  return [...new Set([...candidates, ...cited])].slice(0, MAX_CARDS);
}

export interface AnswerApi {
  recognize(audio: Int16Array, signal: AbortSignal): Promise<string>;
  write(
    input: { heard: string; context: string },
    handlers: { onManual?: () => void; onCandidates: (cards: string[]) => void; onText: (text: string) => void },
    signal: AbortSignal,
  ): Promise<void>;
}

/** One draft at a time. Asking again replaces the one in progress. */
export class AnswerRequest {
  private abort: AbortController | null = null;

  constructor(
    private readonly api: AnswerApi,
    private readonly cardIds: ReadonlySet<string>,
    private readonly onView: (view: AnswerView) => void,
  ) {}

  async ask(audio: Int16Array, context: string) {
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    let view: AnswerView = { ...EMPTY_ANSWER, phase: 'listening' };
    const show = (change: Partial<AnswerView>) => {
      // Late results of a replaced request must not overwrite the newer draft.
      if (this.abort !== abort) return;
      view = { ...view, ...change };
      this.onView(view);
    };
    show({});
    try {
      const heard = await this.api.recognize(audio, abort.signal);
      if (abort.signal.aborted) return;
      if (!heard) return show({ phase: 'done', draft: { status: 'unclear', lead: '', points: [] } });
      show({ phase: 'writing', heard });
      let text = '';
      await this.api.write({ heard, context }, {
        onManual: () => show({ draft: {
          status: 'manual', lead: '候補から選択してください。', points: [],
        } }),
        onCandidates: (candidates) => show({ candidates }),
        onText: (part) => { text += part; show({ draft: parseDraft(text, this.cardIds) }); },
      }, abort.signal);
      show({ phase: 'done' });
    } catch {
      show({ phase: 'failed' });
    }
  }

  cancel() {
    this.abort?.abort();
    this.abort = null;
  }
}
