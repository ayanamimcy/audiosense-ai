/**
 * Turns caption events into suggestion requests and decides what the card area shows.
 *
 * A short pause asks early and shows a tentative card. If the speaker goes on, that card is
 * withdrawn. The final text settles the card, reusing the early answer when nothing changed.
 * Translations never reach the card area.
 */
export type TrackedEvent =
  | { type: 'partial' | 'final'; id: number; endMs: number; text: string; pause?: boolean }
  | { type: 'translation' };

export type Suggestion =
  | { status: 'selected'; card: string }
  | { status: 'none' }
  | { status: 'manual'; reason: string };

export interface SuggestRequest {
  question: string;
  previousQuestion: string | null;
  project: string | null;
}

export type Suggest = (
  request: SuggestRequest,
  onCandidates: (cards: string[]) => void,
  signal: AbortSignal,
) => Promise<Suggestion>;

export interface CardView {
  /** The one card shown in full. */
  card: string | null;
  tentative: boolean;
  /** Titles offered for manual choice. */
  candidates: string[];
  /** Why the user has to choose; null while there is nothing to decide. */
  manual: string | null;
}

interface Attempt {
  id: number;
  text: string;
  final: boolean;
  candidates: string[];
  result: Suggestion | null;
  abort: AbortController;
}

const EMPTY: CardView = { card: null, tentative: false, candidates: [], manual: null };

// Punctuation shifts between a preview and the final without changing the question.
const normalize = (text: string) => text.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '');

export class QuestionTracker {
  private settled: CardView = EMPTY;
  private attempt: Attempt | null = null;
  private previousQuestion: string | null = null;
  private project: string | null = null;
  private shown = JSON.stringify(EMPTY);

  constructor(private readonly suggest: Suggest, private readonly onView: (view: CardView) => void) {}

  /** Set by the user. It is never guessed from what they may have said. */
  selectProject(project: string | null) {
    this.project = project;
  }

  handle(event: TrackedEvent) {
    if (event.type === 'translation') return;
    const text = normalize(event.text);
    const same = this.attempt?.id === event.id && normalize(this.attempt.text) === text;
    if (event.type === 'partial' && !event.pause) {
      if (this.attempt?.id === event.id && !same) this.withdraw();
      return;
    }
    if (same) {
      if (event.type === 'final') this.attempt!.final = true;
    } else {
      this.withdraw();
      if (text) this.start(event.id, event.text, event.type === 'final');
    }
    this.render();
  }

  reset() {
    this.withdraw();
    this.settled = EMPTY;
    this.previousQuestion = null;
    this.render();
  }

  private start(id: number, text: string, final: boolean) {
    const attempt: Attempt = { id, text, final, candidates: [], result: null, abort: new AbortController() };
    this.attempt = attempt;
    const request = { question: text, previousQuestion: this.previousQuestion, project: this.project };
    void this.suggest(request, (cards) => {
      if (this.attempt !== attempt) return;
      attempt.candidates = cards;
      this.render();
    }, attempt.abort.signal).catch((): Suggestion => ({ status: 'manual', reason: 'unavailable' })).then((result) => {
      // A withdrawn attempt may still answer. It must not replace a newer card.
      if (this.attempt !== attempt) return;
      attempt.result = result;
      this.render();
    });
  }

  private withdraw() {
    this.attempt?.abort.abort();
    this.attempt = null;
    this.render();
  }

  private render() {
    const attempt = this.attempt;
    let view = this.settled;
    if (attempt?.result) {
      const { result } = attempt;
      if (result.status === 'selected') {
        view = { card: result.card, tentative: !attempt.final, candidates: attempt.candidates, manual: null };
      } else if (result.status === 'manual') {
        // Keep the current card readable while offering alternatives.
        view = { ...this.settled, candidates: attempt.candidates, manual: result.reason };
      }
      if (attempt.final) {
        this.settled = view;
        // Small talk with no card does not become the topic of the next follow-up.
        if (result.status === 'selected') this.previousQuestion = attempt.text;
        this.attempt = null;
      }
    }
    const key = JSON.stringify(view);
    if (key === this.shown) return;
    this.shown = key;
    this.onView(view);
  }
}
