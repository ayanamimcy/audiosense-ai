import type { CardView, TrackedEvent } from './questionTracker';

export interface Turn {
  id: string;
  kind: string;
  question: string;
  startMs: number;
  /** Annotated end of speech. */
  endMs: number;
  /** Acceptable cards; empty means the shown card must not change. */
  expected: string[];
  /** Related cards: neither right nor wrong when shown. */
  tolerated?: string[];
  project?: string | null;
}

export interface Scenario {
  application: string;
  turns: Turn[];
}

export interface ReplayLog {
  events: { at: number; event: TrackedEvent }[];
  views: { at: number; view: CardView }[];
}

export interface TurnResult {
  id: string;
  kind: string;
  recognized: string;
  /** All delays are measured from the annotated end of speech; null when it never happened. */
  pauseMs: number | null;
  candidateMs: number | null;
  /** When the right card appeared and then stayed until the next question. */
  correctMs: number | null;
  finalMs: number | null;
  settledMs: number | null;
  /** Wrong cards shown in full during this turn, including ones withdrawn later. */
  wrong: string[];
  endedOn: string | null;
  ok: boolean;
}

const EMPTY: CardView = { card: null, tentative: false, candidates: [], manual: null };

export function scoreTurns(turns: readonly Turn[], log: ReplayLog): TurnResult[] {
  return turns.map((turn, index) => {
    const until = turns[index + 1]?.startMs ?? Infinity;
    const inTurn = (at: number) => at >= turn.startMs && at < until;
    const before = log.views.filter((item) => item.at < turn.startMs).at(-1)?.view ?? EMPTY;
    const views = log.views.filter((item) => inTurn(item.at));
    const events = log.events.filter((item) => inTurn(item.at));
    const since = (at: number | undefined) => (at === undefined ? null : Math.max(0, Math.round(at - turn.endMs)));

    const right = (view: CardView) => Boolean(view.card && turn.expected.includes(view.card));
    const last = views.at(-1)?.view ?? before;
    let correctAt: number | undefined;
    for (const item of views) {
      if (!right(item.view)) correctAt = undefined;
      else correctAt ??= item.at;
    }
    // The previous question may already have shown the same card.
    if (!views.length && right(before)) correctAt = turn.endMs;

    const wrong: string[] = [];
    let current = before.card;
    for (const { view } of views) {
      if (view.card && view.card !== current && view.card !== before.card && !right(view) && !turn.tolerated?.includes(view.card)) wrong.push(view.card);
      current = view.card;
    }
    const finals = events.filter((item) => item.event.type === 'final');
    return {
      id: turn.id,
      kind: turn.kind,
      recognized: finals.map((item) => (item.event.type === 'final' ? item.event.text : '')).join(' / '),
      pauseMs: since(events.find((item) => item.at >= turn.endMs && item.event.type === 'partial' && item.event.pause)?.at),
      candidateMs: since(views.find((item) => item.at >= turn.endMs && item.view.candidates.some((id) => turn.expected.includes(id)))?.at),
      correctMs: since(correctAt),
      finalMs: since(finals.at(-1)?.at),
      settledMs: since(views.find((item) => item.at >= turn.endMs && right(item.view) && !item.view.tentative)?.at),
      wrong,
      endedOn: last.card,
      ok: turn.expected.length ? right(last)
        : !wrong.length && (last.card === before.card || Boolean(last.card && turn.tolerated?.includes(last.card))),
    };
  });
}

export function percentile(values: readonly number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] : null;
}

/** Accuracy and latency are separate: a miss lowers `correct`, it does not stretch the p95. */
export function summarize(results: readonly TurnResult[], turns: readonly Turn[]) {
  const answerable = new Set(turns.filter((turn) => turn.expected.length).map((turn) => turn.id));
  const hits = results.filter((item) => answerable.has(item.id) && item.ok);
  const others = results.filter((item) => !answerable.has(item.id));
  const spread = (key: 'pauseMs' | 'correctMs' | 'finalMs' | 'settledMs') => {
    const values = hits.map((item) => item[key]).filter((value): value is number => value !== null);
    return { n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
  };
  return {
    answerable: results.filter((item) => answerable.has(item.id)).length,
    correct: hits.length,
    notAnswerable: others.length,
    falseAlarms: others.filter((item) => !item.ok).length,
    wrongFlashes: results.filter((item) => answerable.has(item.id)).reduce((sum, item) => sum + item.wrong.length, 0),
    pauseMs: spread('pauseMs'),
    correctMs: spread('correctMs'),
    finalMs: spread('finalMs'),
    settledMs: spread('settledMs'),
  };
}
