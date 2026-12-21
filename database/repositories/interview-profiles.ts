import { randomUUID } from 'node:crypto';
import { db } from '../client.js';
import { findWorkspaceRowByUserAndId } from './workspaces-repository.js';
import type { Profile, SavedProfile, LiveScope, InterviewScope } from '../../lib/shared/interview-profile.js';

export async function ownsWorkspace(userId: string, workspaceId: unknown) {
  return typeof workspaceId === 'string' && !!await findWorkspaceRowByUserAndId(userId, workspaceId);
}

function profiles(userId: string, workspaceId: string) {
  return db('interview_profiles').where({ userId, workspaceId });
}

export function listProfiles(userId: string, workspaceId: string) {
  return profiles(userId, workspaceId).select('id','revision','workspaceId','name','resume','job','script').orderBy('name');
}

export async function loadProfile(userId: string, scope: InterviewScope) {
  if (!scope || typeof scope.id !== 'string' || typeof scope.revision !== 'string'
    || !await ownsWorkspace(userId, scope.workspaceId)) return null;
  return profiles(userId, scope.workspaceId).where({ id: scope.id, revision: scope.revision }).first() as Promise<SavedProfile | undefined>;
}

export async function saveProfile(userId: string, workspaceId: string, input: Profile, previous?: InterviewScope) {
  const { name, resume, job, script } = input;
  const data = { name: name.trim(), resume, job, script, revision: randomUUID() };
  if (previous) {
    const count = await profiles(userId, workspaceId).where({ id: previous.id, revision: previous.revision }).update(data);
    return count ? { ...data, workspaceId, id: previous.id } : null;
  }
  const row = { ...data, workspaceId, id: randomUUID() };
  await db('interview_profiles').insert({ ...row, userId });
  return row;
}

export function deleteProfile(userId: string, { workspaceId, id, revision }: InterviewScope) {
  return profiles(userId, workspaceId).where({ id, revision }).delete();
}

export async function beginInterview(userId: string, scope: InterviewScope) {
  const profile = await loadProfile(userId, scope);
  if (!profile) return null;
  const sessionId = randomUUID();
  const { id, revision, workspaceId } = profile;
  await db('interview_sessions').where('expiresAt', '<=', Date.now()).delete();
  await db('interview_sessions').insert({ sessionId, id, revision, expiresAt: Date.now() + 12 * 3600000 });
  return { sessionId, id, revision, workspaceId };
}

export async function liveProfile(userId: string, scope: LiveScope) {
  if (!scope || typeof scope.sessionId !== 'string') return null;
  const profile = await loadProfile(userId, scope);
  if (!profile) return null;
  const { sessionId, id, revision } = scope;
  const active = await db('interview_sessions').where({ sessionId, id, revision }).where('expiresAt', '>', Date.now()).first();
  return active ? profile : null;
}

export async function endInterview(userId: string, scope: LiveScope) {
  if (await liveProfile(userId, scope)) await db('interview_sessions').where({ sessionId: scope.sessionId }).delete();
}
