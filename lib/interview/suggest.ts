import { createHash } from 'node:crypto';
import config from '../config.js';
import logger from '../shared/logger.js';
import {
  buildSelectionMessages, projectEvidence, cardPhrasings, fuseCandidates, isAcknowledgement, lacksReferent,
  parseSelection, rankByKeyword, rankByVector, retrievalText, type AnswerCard, type QuestionContext,
} from './matching.js';

const log = logger.child('interview');
const EMBEDDING_TIMEOUT_MS = 200;
const SELECTION_TIMEOUT_MS = 2000;
const POOL = 5;
const SHOWN = 3;

/**
 * selected: show this card. none: nothing prepared applies. manual: the user has to pick,
 * because the question has no referent or the selection step was unavailable.
 */
export type Suggestion =
  | { status: 'selected'; card: string }
  | { status: 'none' }
  | { status: 'manual'; reason: 'no-referent' | 'timeout' | 'unavailable' };

export interface Candidates {
  cards: string[];
  /** True when embeddings were unavailable and only keywords were used. */
  keywordOnly: boolean;
}

async function embed(texts: string[], kind: 'query' | 'document', signal: AbortSignal) {
  const response = await fetch(`${config.localAudioEngine.baseUrl}/interview/embeddings`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ texts, kind }),
  });
  if (!response.ok) throw new Error(`Embedding runtime returned ${response.status}`);
  return ((await response.json()) as { vectors: number[][] }).vectors;
}

// Do not retain private source text as process-wide map keys.
function vectorKey(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
const vectorCache = new Map<string, number[]>();
const MAX_CACHED_VECTORS = 5000;

/** Embeds cards ahead of the first question; loading the model can take several seconds. */
export async function prepareCards(cards: readonly AnswerCard[], timeoutMs = 60_000) {
  const missing = [...new Set(cards.flatMap(cardPhrasings))].filter((text) => !vectorCache.has(vectorKey(text)));
  if (vectorCache.size + missing.length > MAX_CACHED_VECTORS) vectorCache.clear();
  for (let offset = 0; offset < missing.length; offset += 64) {
    const batch = missing.slice(offset, offset + 64);
    const vectors = await embed(batch, 'document', AbortSignal.timeout(timeoutMs));
    batch.forEach((text, index) => vectorCache.set(vectorKey(text), vectors[index]));
  }
}

async function rankVectors(text: string, cards: readonly AnswerCard[], signal: AbortSignal) {
  if (cards.some((card) => cardPhrasings(card).some((phrase) => !vectorCache.has(vectorKey(phrase))))) {
    throw new Error('Cards are not prepared');
  }
  const [query] = await embed([text], 'query', AbortSignal.any([signal, AbortSignal.timeout(EMBEDDING_TIMEOUT_MS)]));
  return rankByVector(query, cards, cards.map((card) => cardPhrasings(card).map((phrase) => vectorCache.get(vectorKey(phrase))!)));
}

async function select(question: string, candidates: AnswerCard[], context: QuestionContext, signal: AbortSignal) {
  const response = await fetch(`${config.interview.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(config.interview.llmApiKey ? { Authorization: `Bearer ${config.interview.llmApiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.interview.llmModel, temperature: 0, messages: buildSelectionMessages(question, candidates, context),
    }),
  });
  if (!response.ok) throw new Error(`Selection model returned ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  return parseSelection(body.choices?.[0]?.message?.content || '', candidates);
}

/** Cards closest to the text, best first, without asking a model to choose. */
export async function findCards(text: string, cards: readonly AnswerCard[], signal: AbortSignal): Promise<Candidates> {
  const projects = projectEvidence(text, cards);
  if (projects.length) cards = projects;
  const vector = await rankVectors(text, cards, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    log.warn('Interview embeddings unavailable, using keywords', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  const ranked = fuseCandidates(text, cards, { keyword: rankByKeyword(text, cards), vector: vector || [] }, {});
  return { cards: [...new Set([...ranked, ...projects.map(p => p.id)])].slice(0, SHOWN), keywordOnly: !vector };
}

/**
 * `cards` must already be limited to what this user may see in this application.
 * Never logs the question or the cards.
 */
export async function suggest(
  input: { question: string; cards: readonly AnswerCard[]; context: QuestionContext },
  onCandidates: (candidates: Candidates) => void,
  signal: AbortSignal,
): Promise<Suggestion> {
  const { question, cards, context } = input;
  if (!cards.length || isAcknowledgement(question)) return { status: 'none' };

  const text = retrievalText(question, context);
  const keyword = rankByKeyword(text, cards);
  const vector = await rankVectors(text, cards, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    log.warn('Interview embeddings unavailable, using keywords', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  const ranked = fuseCandidates(question, cards, { keyword, vector: vector || [] }, context);
  onCandidates({ cards: ranked.slice(0, SHOWN), keywordOnly: !vector });

  if (lacksReferent(question, context)) return { status: 'manual', reason: 'no-referent' };
  if (!config.interview.llmBaseUrl) return { status: 'manual', reason: 'unavailable' };
  if (!ranked.length) return { status: 'none' };
  const timeout = AbortSignal.timeout(SELECTION_TIMEOUT_MS);
  try {
    const candidates = ranked.slice(0, POOL).map((id) => cards.find((card) => card.id === id)!);
    const card = await select(question, candidates, context, AbortSignal.any([signal, timeout]));
    if (card === undefined) return { status: 'manual', reason: 'unavailable' };
    return card === null ? { status: 'none' } : { status: 'selected', card };
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) return { status: 'manual', reason: 'timeout' };
    log.warn('Interview card selection failed', { error: error instanceof Error ? error.message : String(error) });
    return { status: 'manual', reason: 'unavailable' };
  }
}
