import express from 'express';
import fs from 'node:fs/promises';
import config from '../lib/config.js';
import { cardsForApplication, type AnswerCard } from '../lib/interview/matching.js';
import { writeAnswer } from '../lib/interview/answer.js';
import { findCards, prepareCards, suggest } from '../lib/interview/suggest.js';
import logger from '../lib/shared/logger.js';
import { asyncRoute, requireAuthUser } from './middleware.js';

import { beginInterview, endInterview, liveProfile, deleteProfile, listProfiles, loadProfile, ownsWorkspace, saveProfile } from '../database/repositories/interview-profiles.js';
import { personalCards, profileCards, validProfile } from '../lib/shared/interview-profile.js';

// Only fictional cards may be shared across accounts.
let cards: Promise<AnswerCard[]> | undefined;
function replayCards() {
  cards ??= fs.readFile(config.interview.replayCards, 'utf8').then((text) => JSON.parse(text) as AnswerCard[]);
  return cards;
}

const router = express.Router();

router.get('/interview/config', asyncRoute(async (req, res) => {
  requireAuthUser(req);
  const { answerBaseUrl, answerModel } = config.interview;
  return res.json({ host: answerBaseUrl ? new URL(answerBaseUrl).host : null, model: answerModel });
}));

router.get('/interview/profiles', asyncRoute(async (req, res) => {
  const user = requireAuthUser(req);
  const workspaceId = String(req.query.workspaceId || '');
  if (!await ownsWorkspace(user.id, workspaceId)) return res.sendStatus(403);
  res.setHeader('Cache-Control', 'no-store');
  return res.json(await listProfiles(user.id, workspaceId));
}));

router.post('/interview/profiles', asyncRoute(async (req, res) => {
  const user = requireAuthUser(req);
  const input = req.body;
  if (!validProfile(input) || profileCards(input).length > 200) return res.sendStatus(400);
  if (!await ownsWorkspace(user.id, input.workspaceId)) return res.sendStatus(403);
  if (input.id && !await loadProfile(user.id, input)) return res.sendStatus(409);
  const row = await saveProfile(user.id, input.workspaceId, input, input.id ? input : undefined);
  return row ? res.json(row) : res.sendStatus(409);
}));

router.delete('/interview/profiles', asyncRoute(async (req, res) => {
  const user = requireAuthUser(req);
  if (!await loadProfile(user.id, req.body)) return res.sendStatus(404);
  return await deleteProfile(user.id, req.body) ? res.json({ deleted: true }) : res.sendStatus(409);
}));

router.post('/interview/session', asyncRoute(async (req, res) => {
  const scope = await beginInterview(requireAuthUser(req).id, req.body);
  return scope ? res.json(scope) : res.sendStatus(409);
}));

router.delete('/interview/session', asyncRoute(async (req, res) => {
  await endInterview(requireAuthUser(req).id, req.body);
  return res.sendStatus(204);
}));

router.post('/interview/prepare', asyncRoute(async (req, res) => {
  const profile = await loadProfile(requireAuthUser(req).id, req.body);
  if (!profile) return res.sendStatus(409);
  const selected = personalCards(profile);
  try {
    await prepareCards(selected);
    return res.json({ ready: true });
  } catch {
    return res.json({ ready: false });
  }
}));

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
  const user = requireAuthUser(req);
  // The selection-model experiment is restricted to public replay fixtures.
  if (req.body.scope !== undefined) return res.sendStatus(409);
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
const SEARCH_CHARS = 140;

// Audio only goes to the local runtime. It is not stored.
router.post('/interview/recognize', express.raw({ type: 'application/octet-stream', limit: MAX_AUDIO_BYTES }), asyncRoute(async (req, res) => {
  const user = requireAuthUser(req);
  if (req.header('X-Interview-Scope')) {
    let scope;
    try { scope = JSON.parse(req.header('X-Interview-Scope')!); } catch { return res.sendStatus(400); }
    if (!await liveProfile(user.id, scope)) return res.sendStatus(409);
  }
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

// Clients show the cited material as the server split it, so they never parse the profile themselves.
function sourceTexts(cards: readonly AnswerCard[], ids: readonly string[]) {
  const byId = new Map(cards.map(card => [card.id, card]));
  return Object.fromEntries(ids.flatMap(id => {
    const card = byId.get(id);
    if (!card) return [];
    const lines = card.points[0] === card.question ? card.points : [card.question, ...card.points];
    return [[id, lines.join('\n')]];
  }));
}

router.post('/interview/answer', asyncRoute(async (req, res) => {
  const user = requireAuthUser(req);
  const profile = req.body.scope === undefined ? null : await liveProfile(user.id, req.body.scope);
  if (req.body.scope !== undefined && (!profile || profile.name !== req.body.application)) return res.sendStatus(409);
  const heard = optionalText(req.body.heard, 3000);
  const application = optionalText(req.body.application);
  if (!heard || !application) return res.status(400).json({ error: 'heard and application are required.' });
  const context = typeof req.body.context === 'string' ? req.body.context.slice(-5000) : '';
  await stream(res, async (write, signal) => {
    const visible = profile ? personalCards(profile) : cardsForApplication(await replayCards(), application);
    const candidates = findCards(heard.slice(-SEARCH_CHARS), visible, signal)
      .then(found => write('delta', { cards: found.cards, keywordOnly: found.keywordOnly, sources: sourceTexts(visible, found.cards) }), () => {});
    let fallback = false;
    if (!profile || (req.body.generate === true && config.interview.answerBaseUrl)) {
      try {
        // Start generation immediately. Matching only supplies reference links, never a gate.
        await writeAnswer({ heard, context, cards: visible, job: profile?.job }, text => write('delta', { text }), signal);
      } catch (error) {
        if (!profile || signal.aborted) throw error;
        fallback = true;
      }
    } else {
      fallback = true;
    }
    await candidates;
    write('done', { fallback });
  });
}));

export const interviewRouter = router;
