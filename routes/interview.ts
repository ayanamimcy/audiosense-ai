import express from 'express';
import fs from 'node:fs/promises';
import config from '../lib/config.js';
import { cardsForApplication, type AnswerCard } from '../lib/interview/matching.js';
import { prepareCards, suggest } from '../lib/interview/suggest.js';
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

function optionalText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 1000) : null;
}

router.post('/interview/suggest', asyncRoute(async (req, res) => {
  requireAuthUser(req);
  const question = optionalText(req.body.question);
  const application = optionalText(req.body.application);
  if (!question || !application) return res.status(400).json({ error: 'question and application are required.' });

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
    const visible = cardsForApplication(await replayCards(), application);
    const context = {
      project: optionalText(req.body.project),
      previousQuestion: optionalText(req.body.previousQuestion),
    };
    write('done', await suggest({ question, cards: visible, context }, (candidates) => write('delta', candidates), abort.signal));
  } catch {
    write('error', { error: 'Suggestion failed.' });
  }
  return res.end();
}));

export const interviewRouter = router;
