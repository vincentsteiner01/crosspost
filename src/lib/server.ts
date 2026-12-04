// Workflows with an Instagram source run on our server (server/workflows.js),
// so they keep working while this page is closed. This file talks to the server with
// the Crosspost session (session.ts), hands workflows over and reads back what they
// picked up. Everything on the server belongs to the person signed in.
import { integrations } from './config';
import { session, sessionKey, setSession, signedOut, type Me } from './session';
import * as store from './store';
import type { CloudAccount, CloudWorkflow, DeliveryStatus, Post, Workflow } from './store';

const getKey = sessionKey;
const serverUrl = () => integrations().serverUrl;
export const hasServerSession = () => !!getKey();

function requireKey(): string {
  const key = getKey();
  if (key) return key;
  signedOut();
  throw new Error('Bitte melde dich bei Crosspost an.');
}

/** The server no longer accepts this session: back to the sign-in, with its reason. */
async function checkSignedIn(res: Response) {
  if (res.status !== 401 && res.status !== 403) return;
  const data = await res.clone().json().catch(() => ({}));
  if (res.status === 401) signedOut(data.error || 'Deine Anmeldung ist abgelaufen – melde dich neu an.');
  else if (data.code === 'blocked') signedOut(data.error);
}

/** A request with the Crosspost session. */
export async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${serverUrl()}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${requireKey()}` } });
  await checkSignedIn(res);
  return res;
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await authedFetch(path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Der Server antwortete mit ${res.status}`);
  return data as T;
}

/** Runs on the server: the source is Instagram, connected for real. */
export function runsOnServer(w: Workflow) {
  const src = store.account(w.sourceId);
  return !!serverUrl() && src?.platform === 'instagram' && store.isLive(src);
}

// ---------- the person and, for the owner, everyone else ----------
export interface Person { id: string; name: string | null; email: string | null; role: 'owner' | 'member'; created_at: number; last_login: number | null; disabled_at: number | null; google: boolean; accounts: number; posts: number }
export interface Invite { id: string; note: string | null; created_at: number; expires_at: number; used_at: number | null; used_by_name?: string | null; used_by_email?: string | null }

/** Ask the server who is signed in (name, role) and keep it with the session. */
export async function refreshMe() {
  const s = session();
  if (!s || !serverUrl()) return;
  const me = await api<Me>('/api/me');
  // Only if this browser still has the same session (no sign-in in another tab meanwhile).
  if (session()?.key === s.key && JSON.stringify(me) !== JSON.stringify(s.user)) { setSession({ key: s.key, user: me }); store.notify(); }
}

/** Sign out: hand over the latest changes (a few seconds at most), end the session on the server and here. */
export async function logout() {
  const key = getKey();
  await Promise.race([syncNow().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  if (key) fetch(`${serverUrl()}/api/logout`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, keepalive: true }).catch(() => {});
  signedOut(undefined, true);
}

/** Delete the person's Crosspost account and everything the server keeps for them; then nothing of them stays here either. */
export async function deleteMyAccount(cleanup?: () => Promise<unknown>) {
  await api('/api/me', 'DELETE');
  await cleanup?.().catch(() => {});
  const who = store.currentUser()?.email;
  if (who) store.wipeProfile(who);
  signedOut('Dein Crosspost-Konto wurde gelöscht.', true);
}

export const listPeople = () => api<{ users: Person[] }>('/api/users').then((r) => r.users);
export const listInvites = () => api<{ invites: Invite[] }>('/api/invites').then((r) => r.invites);
export const createInvite = (note: string) => api<{ invite: Invite; url: string }>('/api/invites', 'POST', { note });
export const revokeInvite = (id: string) => api(`/api/invites/${encodeURIComponent(id)}`, 'DELETE');
export const setBlocked = (id: string, blocked: boolean) => api(`/api/users/${encodeURIComponent(id)}/${blocked ? 'block' : 'unblock'}`, 'POST');

let syncing: Promise<void> | null = null;
/**
 * Every device shows the same accounts and workflows. First take over what other
 * devices did, then hand over this device's sign-ins, workflows and removals.
 */
export function syncNow(): Promise<void> {
  syncing ??= doSync().finally(() => { syncing = null; });
  return syncing;
}

async function doSync() {
  if (!serverUrl() || !getKey()) return;
  const st = await api<{ accounts: CloudAccount[]; workflows: (CloudWorkflow & { last_checked: number | null; last_error: string | null })[] }>('/api/state');
  store.mergeCloudState(st.accounts, st.workflows);
  flowState = new Map(st.workflows.map((w) => [w.id, { id: w.id, active: w.active ? 1 : 0, last_checked: w.last_checked, last_error: w.last_error }]));
  const flows = store.workflows().filter(runsOnServer);
  const live = store.accounts().filter((a) => a.auth);
  const removed = store.pendingRemovals();
  const accounts = live.slice(0, 25).map((a) => ({
    id: a.id, platform: a.platform, handle: a.handle, remote_id: a.auth!.remoteId,
    access_token: a.auth!.accessToken, refresh_token: a.auth!.refreshToken, expires_at: a.auth!.expiresAt,
  }));
  await api('/api/sync', 'PUT', {
    accounts,
    removed,
    workflows: flows.map((w) => ({
      id: w.id, name: w.name, source_id: w.sourceId, destination_ids: w.destinationIds, active: w.active, auto_publish: w.autoPublish,
      caption_template: w.captionTemplate, hashtags: w.hashtags, delay_minutes: w.delayMinutes,
    })),
  });
  store.markSynced(accounts.map((a) => a.id), flows.map((w) => w.id), removed);
}

let syncTimer: number | undefined;
/** Sync shortly after a change; several changes in a row make one request. */
export function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => { syncNow().catch((e) => console.warn('Workflow sync failed:', e)); }, 400);
}

// ---------- planned posts and older Instagram videos ----------
export interface InstagramVideo { id: string; caption: string; thumbnail_url: string | null; permalink: string | null; timestamp: number | null; reel: boolean; downloadable: boolean; crossposted: boolean }

export async function listInstagramVideos(accountId: string, after?: string) {
  await syncNow();
  return api<{ videos: InstagramVideo[]; next: string | null }>(`/api/instagram/media?account=${encodeURIComponent(accountId)}${after ? `&after=${encodeURIComponent(after)}` : ''}`);
}

/** Cloudflare takes at most 100 MB per request on the free plan. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Put a file on the server (kept until every platform has it); reports progress in percent. */
export async function uploadForLater(file: File, onProgress?: (pct: number) => void): Promise<string> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`Das Video hat ${Math.round(file.size / 1048576)} MB, der Server nimmt höchstens 100 MB. Exportiere es etwas kleiner (z. B. in 1080p) und versuch es noch einmal.`);
  const send = (key: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${serverUrl()}/media?purpose=schedule&name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Authorization', `Bearer ${key}`);
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
    xhr.onerror = () => reject(new Error('Die Verbindung zum Server ist beim Hochladen abgebrochen.'));
    xhr.send(file);
  });
  const res = await send(requireKey());
  if (res.status === 401) signedOut('Deine Anmeldung ist abgelaufen – melde dich neu an.');
  const data = (() => { try { return JSON.parse(res.body); } catch { return {}; } })();
  if (res.status === 413) throw new Error('Das Video ist zu groß für den Server (max. 100 MB).');
  if (res.status < 200 || res.status >= 300 || !data.key) throw new Error(data.error || 'Das Video konnte nicht auf den Server hochgeladen werden.');
  return data.key;
}

export type PostSource = { type: 'upload'; key: string; thumbnail_url?: string } | { type: 'inbox'; id: string; thumbnail_url?: string } | { type: 'instagram'; account_id: string; media_id: string; permalink?: string; thumbnail_url?: string };
export interface ServerDelivery { account_id: string; caption: string; options?: Record<string, unknown> }

/** The server publishes at scheduled_at, also while this page is closed. */
export async function planServerPost(body: { title: string; caption: string; source: PostSource; scheduled_at: number; draft: boolean; deliveries: ServerDelivery[] }) {
  await syncNow();
  const r = await api<{ id: string; scheduled_at: number }>('/api/posts', 'POST', body);
  await refreshServerPosts().catch(() => {});
  // Publishing can take a while (YouTube uploads): let it run, the content list follows along.
  if (!body.draft && r.scheduled_at <= Date.now() + 5000) api('/api/tick', 'POST').then(() => refreshServerPosts()).catch(() => {});
  return r;
}

// ---------- what the server picked up ----------
interface ServerJob { id: string; account_id: string; platform: string; status: string; caption: string | null; url: string | null; error: string | null; scheduled_at: number; updated_at: number | null; options: string | null }

// Until the draft is posted (then the server knows its address).
const inInbox = (j: ServerJob) => j.platform === 'tiktok' && j.status === 'published' && !j.url && /"tiktok_mode":"inbox"/.test(j.options ?? '');
interface ServerItem { id: string; kind: 'workflow' | 'upload' | 'instagram'; title: string | null; workflow_id: string; source_media_id: string; source_account_id: string | null; caption: string | null; permalink: string | null; thumbnail_url: string | null; created_at: number; jobs: ServerJob[] }
export interface ServerWorkflowState { id: string; active: number; last_checked: number | null; last_error: string | null }

const STATUS: Record<string, DeliveryStatus> = { draft: 'draft', scheduled: 'scheduled', processing: 'publishing', published: 'published', failed: 'failed' };
let flowState = new Map<string, ServerWorkflowState>();
export const serverWorkflowState = (id: string) => flowState.get(id);

function toPost(i: ServerItem): Post {
  const caption = i.caption ?? '';
  const waiting = i.jobs.filter((j) => j.status === 'scheduled' || j.status === 'draft').map((j) => j.scheduled_at);
  const fromInstagram = i.kind !== 'upload';
  return {
    id: `srv-${i.id}`,
    remote: { itemId: i.id, permalink: i.permalink ?? undefined, kind: i.kind, mediaId: fromInstagram ? i.source_media_id : undefined, sourceAccountId: i.source_account_id ?? undefined },
    title: (i.title || caption.split('\n').map((s) => s.trim()).find(Boolean) || (fromInstagram ? 'Instagram-Video' : 'Video')).slice(0, 80), caption,
    mediaName: fromInstagram ? 'Instagram-Video' : 'Video', mediaType: 'video/mp4', mediaSize: 0, thumb: i.thumbnail_url ?? undefined,
    createdAt: i.created_at, scheduledAt: waiting.length ? Math.min(...waiting) : i.created_at, workflowId: i.kind === 'workflow' ? i.workflow_id : undefined,
    deliveries: i.jobs.map((j) => ({ accountId: j.account_id, status: STATUS[j.status] ?? 'failed', caption: j.caption ?? '', error: j.error ?? undefined, url: j.url ?? undefined, at: j.updated_at ?? undefined, label: inInbox(j) ? store.TIKTOK_INBOX_LABEL : undefined })),
  };
}

export async function refreshServerPosts() {
  if (!serverUrl() || !getKey()) return;
  const data = await api<{ items: ServerItem[]; workflows: ServerWorkflowState[] }>('/api/posts');
  flowState = new Map(data.workflows.map((w) => [w.id, w]));
  store.setRemotePosts(data.items.map(toPost));
}

/** While the page is open, move due jobs along faster than the 5-minute cron. */
export async function serverHeartbeat() {
  if (!getKey()) return;
  await refreshInbox().catch(() => {});
  await refreshServerPosts();
  const now = Date.now();
  const busy = store.allPosts().some((p) => p.remote && p.deliveries.some((d) => d.status === 'publishing' || (d.status === 'scheduled' && p.scheduledAt <= now)));
  if (busy) {
    await api('/api/tick', 'POST');
    await refreshServerPosts();
  }
}

export async function runServerWorkflow(id: string) {
  await syncNow();
  const r = await api<{ found: number; processed: number }>(`/api/workflows/${id}/run`, 'POST');
  await refreshServerPosts().catch(() => {});
  return r;
}

export async function itemAction(itemId: string, action: 'approve' | 'retry' | 'delete') {
  await api(action === 'delete' ? `/api/items/${itemId}` : `/api/items/${itemId}/${action}`, action === 'delete' ? 'DELETE' : 'POST');
  if (action !== 'delete') await api('/api/tick', 'POST').catch(() => {});
  await refreshServerPosts();
}

// ---------- inbox: videos shared from the iPhone ----------
export interface InboxItem { id: string; name: string; type: string; size: number; created_at: number; url: string }
let inbox: InboxItem[] = [];
export const inboxItems = () => inbox;

export async function refreshInbox() {
  if (!serverUrl() || !getKey()) return inbox;
  const data = await api<{ items: InboxItem[] }>('/api/inbox');
  const changed = JSON.stringify(data.items) !== JSON.stringify(inbox);
  inbox = data.items;
  if (changed) store.notify();
  return inbox;
}

export async function deleteInboxItem(id: string) {
  await api(`/api/inbox/${encodeURIComponent(id)}`, 'DELETE');
  await refreshInbox();
}

/** A key for the iPhone Shortcut; a new key ends the previous one. */
export const createShortcutKey = () => api<{ key: string }>('/api/shortcut-key', 'POST').then((r) => r.key);
export const inboxEndpoint = () => `${serverUrl()}/api/inbox`;

// ---------- statistics: views, likes … per platform (server/stats.js) ----------
export type Metric = 'views' | 'likes' | 'comments' | 'shares' | 'saves' | 'reach';
export const METRICS: Metric[] = ['views', 'likes', 'comments', 'shares', 'saves', 'reach'];
/** One reading: [taken_at, …the numbers in the order of METRICS]. */
export type Reading = [number, ...(number | null)[]];
export type StatEntry = {
  platform: string; account_id: string; handle: string | null;
  /** ok: the server follows the numbers · link: a TikTok draft, video not found yet · none: no numbers for this one */
  state: 'ok' | 'link' | 'none';
  /** TikTok without numbers yet: a draft in the app (inbox) or a private post (direct); searching: the server still looks for it. */
  mode?: 'inbox' | 'direct'; searching?: boolean;
  /** The Instagram original a workflow or cross-post started from. */
  source?: boolean; job_id?: string; remote_id?: string; url?: string | null;
  posted_at?: number | null; fetched_at?: number | null; next_check?: number | null; error?: string | null; note?: string | null;
  history?: Reading[];
} & Partial<Record<Metric, number | null>>;
export interface StatVideo { id: string; kind: 'workflow' | 'upload' | 'instagram'; title: string; caption: string; created_at: number; thumbnail_url: string | null; entries: StatEntry[] }
export interface TikTokVideo { id: string; title: string; created_at: number | null; cover: string | null; url: string | null; views: number | null; linked: boolean }

let stats: { videos: StatVideo[]; at: number } | null = null;
let statsLoading: Promise<unknown> | null = null;
let statsError: { message: string; at: number } | null = null;
export const statsData = () => stats;
export const statsProblem = () => statsError?.message;
export const statsBusy = () => !!statsLoading;

/** The numbers from the server; `fresh`: ask the platforms now (each video at most every 10 minutes). */
export function loadStats(fresh = false): Promise<unknown> {
  if (statsLoading) return statsLoading;
  statsLoading = (async () => {
    if (!serverUrl()) throw new Error('Statistiken brauchen den Crosspost-Server (Einstellungen → Integrationen).');
    requireKey();
    const data = fresh ? await api<{ videos: StatVideo[] }>('/api/stats/refresh', 'POST') : await api<{ videos: StatVideo[] }>('/api/stats');
    stats = { videos: data.videos, at: Date.now() };
    statsError = null;
  })().catch((e: Error) => { statsError = { message: e.message, at: Date.now() }; throw e; })
    .finally(() => { statsLoading = null; store.notify(); });
  store.notify();
  return statsLoading;
}

/** Load once when a page shows the numbers; again after a minute; not over and over after an error. */
export function ensureStats() {
  const now = Date.now();
  if (statsLoading || (statsError && now - statsError.at < 60_000) || (stats && now - stats.at < 60_000)) return;
  loadStats().catch(() => {});
}

export const listTikTokVideos = (accountId: string) => api<{ videos: TikTokVideo[] }>(`/api/tiktok/videos?account=${encodeURIComponent(accountId)}`);

/** This TikTok video came from that draft. */
export async function linkTikTok(jobId: string, remoteId: string) {
  await api('/api/stats/link', 'POST', { job_id: jobId, remote_id: remoteId });
  // A load that started before the link would show the old state: wait for it, then load again.
  await statsLoading?.catch(() => {});
  // The link is saved; showing it is a bonus.
  await loadStats().catch(() => {});
  await refreshServerPosts().catch(() => {});
}
