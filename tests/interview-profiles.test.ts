import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { numberedAnswers, profileCards, personalCards } from '../lib/shared/interview-profile.js';
import { Startup } from '../src/features/interview-live/model/startup.js';

const temp = mkdtempSync(join(tmpdir(), 'audiosense-interview-'));
Object.assign(process.env, { DB_TYPE: 'sqlite3', SQLITE_FILENAME: join(temp,'test.sqlite'), UPLOAD_DIR: temp, NODE_ENV: 'test' });
const completions: any[] = [];
const fake = express();
fake.use(express.json());
fake.post('/chat/completions', (req, res) => {
  completions.push(req.body);
  if (completions.length > 1) return res.sendStatus(503);
  res.type('text/event-stream');
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '設計を担当します。' } }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
const provider = fake.listen(0, '127.0.0.1');
await new Promise<void>(resolve => provider.once('listening',resolve));
test.after(() => { provider.closeAllConnections(); provider.close(); });
Object.assign(process.env, {
  INTERVIEW_ANSWER_BASE_URL: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port,
  INTERVIEW_ANSWER_MODEL: 'gpt-6.2-sol', INTERVIEW_ANSWER_API_KEY: '', INTERVIEW_ANSWER_REASONING_EFFORT: 'low',
});

const { db, runMigrations } = await import('../db.js');
const { interviewRouter } = await import('../routes/interview.js');
const { liveProfile } = await import('../database/repositories/interview-profiles.js');


test('startup cancels both current and late resources, but leaves committed ones live', () => {
  const releases: string[] = [];
  const release = (name: string) => { releases.push(name); };
  const pending = new Startup();
  pending.own('screen', release);
  pending.own('socket', release);
  pending.cancel();
  pending.cancel();
  assert.throws(() => pending.own('late microphone', release), /cancelled/);
  const committed = new Startup();
  committed.own('live', release);
  committed.commit();
  committed.cancel();
  assert.deepEqual(releases, ['socket','screen','late microphone']);
});

const draft = { workspaceId: 'one', name: 'Company', resume: 'My experience', job: 'Job requirement',
  script: '# 転職理由\r\n- 設計\r\n## 志望動機\n事業内容' };

test('Markdown import preserves provenance and keeps job requirements separate', () => {
  const cards = profileCards(draft);
  assert.deepEqual(cards.map(c => c.points), [['設計'],['事業内容']]);
  const selected = personalCards(draft);
  assert.equal(selected.length,3);
  assert.deepEqual(selected[2].points,[draft.resume]);
  assert.equal(JSON.stringify(selected).includes(draft.job), false);
  const script = numberedAnswers('cover\nQ1. 問題\n回答。\n2｜Section\nQ2. Why?\nBecause\n3｜Private notes\nprivate');
  assert.deepEqual(profileCards({...draft,script}).map(c=>c.points),[['回答。'],['Because']]);
});

test('profile HTTP access, scoped sessions, stale revisions and migration rollback', async t => {
  t.after(() => db.destroy());
  await runMigrations();
  for (const id of ['a','b']) {
    await db('users').insert({id,name:id,email:id+'@example.com',passwordHash:'unused',createdAt:1});
  }
  for (const id of ['one','two','three']) {
    await db('workspaces').insert({id,name:id,userId:id==='three'?'b':'a',createdAt:1,updatedAt:1});
  }
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    Object.assign(req, { authUser: { id: req.headers['x-user'] } });
    next();
  }, interviewRouter);
  const server = app.listen(0,'127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const request = (path: string, body?: unknown, user='a', method=body?'POST':'GET') =>
    fetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/interview/'+path,{
      method,headers:{'Content-Type':'application/json','X-User':user},body:JSON.stringify(body)
    });
  assert.equal((await request('profiles',draft,'b')).status,403);
  const first = await (await request('profiles',draft)).json();
  const second = await (await request('profiles',{...draft,workspaceId:'two',resume:'Forbidden resume'})).json();
  assert.ok(first.id && second.id);
  assert.equal((await request('profiles?workspaceId=one',undefined,'b')).status,403);
  assert.deepEqual(await (await request('profiles?workspaceId=one')).json(),[first]);
  const scope = await (await request('session',first)).json();
  assert.equal((await liveProfile('a',scope))?.resume,draft.resume);
  for (const bad of [{...scope,workspaceId:'two'},{...scope,...second},{...scope,sessionId:'unknown'}]) {
    assert.equal((await request('answer',{scope:bad,application:draft.name,heard:'test'})).status,409);
  }
  assert.equal((await request('suggest',{scope,application:draft.name,question:'test'},'b')).status,409);
  const input = { scope, application: draft.name, heard: '設計について', context: '前の質問' };
  const matched = await (await request('answer',input)).text();
  assert.match(matched, /"fallback":true/);
  assert.equal(completions.length,0);
  const found = matched.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
    .find(event => event.cards);
  assert.ok(found.cards.length);
  assert.deepEqual(Object.keys(found.sources), found.cards);
  const own = personalCards(draft);
  for (const id of found.cards) {
    const card = own.find(c => c.id === id)!;
    assert.ok(found.sources[id].includes(card.points.at(-1)!));
  }
  const streamed = await (await request('answer',{...input, generate:true})).text();
  assert.match(streamed,/設計を担当します。/);
  assert.match(streamed,/"fallback":false/);
  const sent = completions[0];
  assert.equal(sent.model,'gpt-6.2-sol');
  assert.equal(sent.reasoning_effort,'low');
  assert.equal(sent.stream,true);
  assert.match(sent.messages[0].content,/My experience/);
  assert.match(sent.messages[0].content,/Job requirement/);
  assert.doesNotMatch(sent.messages[0].content,/Forbidden resume/);
  assert.match(sent.messages[1].content,/前の質問/);
  assert.match(await (await request('answer',{...input, generate:true})).text(), /"fallback":true/);
  assert.equal((await request('session',scope,'a','DELETE')).status,204);
  assert.equal(await liveProfile('a',scope),null);
  const beforeEdit = await (await request('session',first)).json();
  const updated = await (await request('profiles',{...first,resume:'updated'})).json();
  assert.equal(await liveProfile('a',beforeEdit),null);
  assert.equal((await request('profiles',first)).status,409);
  assert.equal((await request('profiles',updated,'b','DELETE')).status,404);
  assert.equal((await request('profiles',updated,'a','DELETE')).status,200);
  assert.deepEqual(await (await request('profiles?workspaceId=one')).json(),[]);
  const migration = await import('../database/migrations/202612170001_interview_profiles.cjs');
  await migration.down(db);
  assert.equal(await db.schema.hasTable('interview_profiles'),false);
  await migration.up(db);
});

test('career highlights retrieve a whole project, not future plans or a size heading', async () => {
  const { findCards } = await import('../lib/interview/suggest.js');
  const { buildAnswerMessages } = await import('../lib/interview/answer.js');
  const cards = personalCards({ ...draft, script: '# 3〜5年後のキャリアは？\n開発リードを目指します。',
    resume: '図書館アプリ\n【プロジェクト概要】\n返却管理\n【実績・取り組み】\n返却通知を実装\n【チーム規模】\n約6名\n■資格\n試験合格' });
  const heard = 'あなたがこれまでのキャリアで最も成功したプロジェクトについて、具体的な数値や成果を含めて教えていただけますか?';
  const result = await findCards(heard, cards, new AbortController().signal);
  assert.deepEqual(result.cards, ['cv-1']);
  assert.equal(cards[1].points.at(-1), '約6名');
  assert.match(buildAnswerMessages({ heard, cards, context: '' })[1].content, /規模は成果指標ではない/);
  assert.doesNotMatch(buildAnswerMessages({ heard: '今後のキャリアは？', cards, context: '' })[1].content, /回答方針/);
});
