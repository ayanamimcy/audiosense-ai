import express from 'express';
import fs from 'node:fs/promises';
import config from '../lib/config.js';
import { cardsForApplication, type AnswerCard } from '../lib/interview/matching.js';
import { writeAnswer } from '../lib/interview/answer.js';
import { findCards, prepareCards, suggest } from '../lib/interview/suggest.js';
import logger from '../lib/shared/logger.js';
import { asyncRoute, requireAuthUser } from './middleware.js';

// Replay only. Stored cards replace this file in C4.
let cards: Promise<AnswerCard[]> | undefined;
function replayCards() {
  cards ??= fs.readFile(config.interview.replayCards, 'utf8').then((text) => JSON.parse(text) as AnswerCard[]);
  return cards;
}

const router = express.Router();

router.get('/interview/replay', asyncRoute(async (req, res) => {
  requireAuthUser(req);
  const all = await replayCards();
  await prepareCards(all);
  return res.json({ cards: all });
}));

function optionalText(value: unknown, limit = 1000) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : null;
}

/** Streams until the work ends or the client leaves. Errors are logged by message only. */
async function stream(res: express.Response, run: (write: (event: string, payload: unknown) => void, signal: AbortSignal) => Promise<void>) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const write = (event: string, payload: unknown) => {
    if (!abort.signal.aborted) res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  try {
    await run(write, abort.signal);
  } catch (error) {
    if (!abort.signal.aborted) {
      logger.warn('Interview request failed', { error: error instanceof Error ? error.message : String(error) });
      write('error', { error: 'Suggestion failed.' });
    }
  }
  res.end();
}

router.post('/interview/suggest', asyncRoute(async (req, res) => {
  requireAuthUser(req);
  const question = optionalText(req.body.question);
  const application = optionalText(req.body.application);
  if (!question || !application) return res.status(400).json({ error: 'question and application are required.' });

  await stream(res, async (write, signal) => {
    const visible = cardsForApplication(await replayCards(), application);
    const context = {
      project: optionalText(req.body.project),
      previousQuestion: optionalText(req.body.previousQuestion),
    };
    write('done', await suggest({ question, cards: visible, context }, (candidates) => write('delta', candidates), signal));
  });
}));

const MAX_AUDIO_BYTES = 30 * 16000 * 2;
// A question is usually at the very end; earlier speech pulls the search towards other cards.
const SEARCH_CHARS = 60;

// Audio only goes to the local runtime. It is not stored.
router.post('/interview/recognize', express.raw({ type: 'application/octet-stream', limit: MAX_AUDIO_BYTES }), asyncRoute(async (req, res) => {
  requireAuthUser(req);
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Audio is required.' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  try {
    const response = await fetch(`${config.localAudioEngine.baseUrl}/interview/recognize`, {
      method: 'POST',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(req.body),
    });
    if (!response.ok) throw new Error(`Runtime returned ${response.status}`);
    return res.json({ text: ((await response.json()) as { text: string }).text });
  } catch (error) {
    if (abort.signal.aborted) return;
    logger.warn('Question recognition failed', { error: error instanceof Error ? error.message : String(error) });
    return res.status(503).json({ error: 'Could not recognize the question.' });
  }
}));

router.post('/interview/answer', asyncRoute(async (req, res) => {
  requireAuthUser(req);
  const heard = optionalText(req.body.heard, 3000);
  const application = optionalText(req.body.application);
  if (!heard || !application) return res.status(400).json({ error: 'heard and application are required.' });
  const context = typeof req.body.context === 'string' ? req.body.context.slice(-5000) : '';

  await stream(res, async (write, signal) => {
    const visible = cardsForApplication(await replayCards(), application);
    // The search takes milliseconds but must not hold back or fail the answer.
    const candidates = findCards(heard.slice(-SEARCH_CHARS), visible, signal)
      .then((found) => write('delta', { cards: found.cards }), () => {});
    await writeAnswer({ heard, context, cards: visible }, (text) => write('delta', { text }), signal);
    await candidates;
    write('done', {});
  });
}));

export const interviewRouter = router;
