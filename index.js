// Host half of @heeweelee/dsh-session-plugin.
//
// Ported 1:1 from the dynamic Cordis plugin `sess-7/pkg-9`
// ("Session Input History + Archive") with one architectural change: the
// dynamic runtime's `harness.handle(...)` / `host.call(...)` private RPC is
// replaced by plain JSON routes on the Host `webServer` service, which the
// Client half fetches from the same origin.
//
// Deletion semantics (0.1.9+): the destructive route PERMANENTLY deletes the
// session's local log directory from disk (irreversible) AND removes it from
// the workspace view. File removal alone leaves a ghost row: the workspace
// record still accounts the id and the client session list still holds the
// summary, so clicking the leftover row fails with "session not found".
// After removing the files, publish a catalog removal, detach the workspace
// membership and clear any archive or pin markers. DSH has no delete-session
// API, so the plugin resolves the backend-owned
// artifact and removes all canonical JSONL generations in its session directory
// (plus the directory if empty). Busy sessions (a
// turn running or background jobs active) are refused with 409 — idle and
// cold sessions are deletable (0.1.11+: merely viewing a session mounts its
// agent, so "mounted ⇒ busy" blocked even the idle current session).
//
// Performance notes (measured on an ~9 MB zstd session log):
//   - ctx.sessionQuery.readSession() decompresses and replay-validates the whole
//     log, taking ~3.6s. It is only ever run on a cache miss or when the client
//     explicitly forces a refresh (`refresh=1`) after sending a message.
//   - Two cache layers keep normal recall instant:
//       1. in-memory TTL cache (~1s) absorbs bursts right after a send;
//       2. a disk-persisted cache (this plugin's own state file) survives DSH
//          restarts, so the FIRST recall after a restart hits disk (<10ms)
//          instead of replaying the whole log.
//   - Only the most recent N user messages are kept (configurable, default 100),
//     so the folded history and cache stay bounded.

import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, readdirSync, unlinkSync } from 'node:fs'
import { rm, readdir, rmdir, lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname, basename, isAbsolute, normalize, sep } from 'node:path'

export const name = 'dsh-session-plugin'
export const inject = ['sessionQuery', 'workspaceRegistry', 'webServer']

const ROUTE_HISTORY = '/api/dsh-session-plugin/history'
const ROUTE_SESSIONS = '/api/dsh-session-plugin/sessions'
const ROUTE_DELETED = '/api/dsh-session-plugin/deleted'
// Canonical destructive route. ROUTE_ARCHIVE is kept as a legacy alias with
// IDENTICAL destructive behavior since 0.1.8 (old clients still call it);
// new clients call ROUTE_DELETE.
const ROUTE_DELETE = '/api/dsh-session-plugin/delete'
const ROUTE_ARCHIVE = '/api/dsh-session-plugin/archive'

// ---------------------------------------------------------------------------
// Configuration & disk cache state
// ---------------------------------------------------------------------------

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CONFIG_PATH = join(DSH_HOME, 'dsh-session-plugin.json')
const CACHE_PATH = join(DSH_HOME, 'dsh-session-plugin-history-cache.json')

/** Default recall window: keep the most recent N user messages per session. */
const DEFAULT_HISTORY_LIMIT = 100
/** Hard ceiling so a typo in the config cannot balloon memory/disk. */
const MAX_HISTORY_LIMIT = 10000
/** Single-entry truncation so one huge paste cannot balloon memory/disk. */
const DEFAULT_MAX_CHARS_PER_ENTRY = 4000
const MAX_CHARS_PER_ENTRY_CEIL = 20000

let historyLimit = DEFAULT_HISTORY_LIMIT
let maxCharsPerEntry = DEFAULT_MAX_CHARS_PER_ENTRY
/** When true, skip disk persistence (memory TTL cache still works). */
let disableDiskCache = false

function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    const n = raw && typeof raw.historyLimit === 'number' ? Math.floor(raw.historyLimit) : NaN
    if (Number.isFinite(n) && n > 0) {
      historyLimit = Math.min(n, MAX_HISTORY_LIMIT)
    }
    const m = raw && typeof raw.maxCharsPerEntry === 'number' ? Math.floor(raw.maxCharsPerEntry) : NaN
    if (Number.isFinite(m) && m > 0) {
      maxCharsPerEntry = Math.min(m, MAX_CHARS_PER_ENTRY_CEIL)
    }
    if (raw && raw.disableDiskCache === true) disableDiskCache = true
  } catch {
    // no config file / unreadable → defaults
  }
}

function truncateEntry(text) {
  if (typeof text !== 'string') return ''
  if (text.length <= maxCharsPerEntry) return text
  return text.slice(0, maxCharsPerEntry) + '…（已截断）'
}

// { version: 3, sessions: { [sessionId]: { ts, history, limit } } } — history is
// the folded, capped + truncated user-message list, so the file stays small.
// `limit` records the historyLimit the entry was folded with; a config change
// invalidates stale entries instead of serving a permanently truncated list.
let diskCache = null

function loadDiskCache() {
  if (disableDiskCache) {
    diskCache = { version: 3, sessions: {} }
    // disableDiskCache means "no plaintext on disk": remove a stale cache
    // file left by an earlier run instead of leaving it behind.
    try { unlinkSync(CACHE_PATH) } catch {}
    return
  }
  try {
    const raw = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
    // Rebuild older caches from the log so failed prompts are included too.
    if (raw && raw.version === 3 && raw.sessions && typeof raw.sessions === 'object') {
      diskCache = raw
      return
    }
  } catch {
    // first boot / corrupt file → fresh state
  }
  diskCache = { version: 3, sessions: {} }
}

/** Remove `*.pid.ts.tmp` files left by a crashed atomicWriteJson. Runs even
 * when the disk cache is disabled, so switching modes never leaves cruft. */
function cleanupStaleTmpFiles() {
  try {
    const dir = dirname(CACHE_PATH)
    const prefix = basename(CACHE_PATH) + '.'
    let names = null
    try { names = readdirSync(dir) } catch { return }
    for (const n of names || []) {
      if (n.startsWith(prefix) && n.endsWith('.tmp')) {
        try { unlinkSync(join(dir, n)) } catch {}
      }
    }
  } catch {}
}

function atomicWriteJson(path, data) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `${basename(path)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, path)
  try { chmodSync(path, 0o600) } catch {}
}

let saveTimer = null
function scheduleSaveDiskCache() {
  if (disableDiskCache) return
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      trimDiskCache()
      atomicWriteJson(CACHE_PATH, diskCache)
    } catch {
      // best-effort persistence; next write retries
    }
  }, 200)
  // A pending timer must never keep the host process alive by itself.
  if (saveTimer && typeof saveTimer.unref === 'function') {
    try { saveTimer.unref() } catch {}
  }
}

function clearSaveTimer() {
  if (saveTimer !== null) {
    try { clearTimeout(saveTimer) } catch {}
    saveTimer = null
  }
}

/** Keep at most 128 sessions in the disk cache (oldest evicted first). */
function trimDiskCache() {
  const keys = Object.keys(diskCache.sessions)
  if (keys.length <= 128) return
  keys.sort((a, b) => (diskCache.sessions[a].ts || 0) - (diskCache.sessions[b].ts || 0))
  for (let i = 0; i < keys.length - 96; i++) delete diskCache.sessions[keys[i]]
}

loadConfig()
loadDiskCache()
cleanupStaleTmpFiles()

// ---------------------------------------------------------------------------
// In-memory TTL cache
// ---------------------------------------------------------------------------

const HISTORY_CACHE_TTL_MS = 1000
const historyCache = new Map() // sessionId -> { expires, history }

function cacheGet(sessionId) {
  const now = Date.now()
  const hit = historyCache.get(sessionId)
  if (hit && hit.expires > now) return hit.history
  if (hit) historyCache.delete(sessionId)
  return undefined
}

function cacheSet(sessionId, history) {
  const now = Date.now()
  historyCache.set(sessionId, { expires: now + HISTORY_CACHE_TTL_MS, history })
  // opportunistic sweep: never grow without bound
  if (historyCache.size > 64) {
    for (const [k, v] of historyCache) {
      if (v.expires <= now) historyCache.delete(k)
    }
  }
}

// ---------------------------------------------------------------------------
// History folding
// ---------------------------------------------------------------------------

function capHistory(history) {
  return history.length > historyLimit ? history.slice(-historyLimit) : history
}

/**
 * Fold the recent user messages of one session.
 *
 * `force` skips every cache (used by the client right after sending a message,
 * when the log definitely gained a new event). Non-forced reads hit the memory
 * cache, then the disk cache, and only fall through to the expensive
 * readSession replay when neither has the session yet.
 *
 * Disk entries record the `limit` they were folded with: when historyLimit is
 * raised, a stale capped entry is treated as a miss so the slow path can
 * refill the full window once (instead of serving a permanently truncated list).
 *
 * @returns {{ history: string[], limit: number }}
 */
async function readInputHistory(ctx, sessionId, force) {
  if (!force) {
    const mem = cacheGet(sessionId)
    if (mem !== undefined) return { history: capHistory(mem), limit: historyLimit }
    const dc = diskCache.sessions[sessionId]
    if (dc && Array.isArray(dc.history) && dc.limit === historyLimit) {
      cacheSet(sessionId, dc.history)
      return { history: capHistory(dc.history), limit: historyLimit }
    }
  }

  let history = []
  try {
    const snap = await ctx.sessionQuery.readSession(sessionId)
    const events = (snap && Array.isArray(snap) ? snap : (snap && snap.events)) || []
    // The inbox insertion is durable before model preparation starts. A failed
    // preparation can leave only that insertion, without a user/message event.
    const byIdentity = new Map()
    for (const ev of events) {
      if (!ev?.data) continue
      const inInbox = ev.type === 'agent/inbox/spliced'
      const messages = inInbox ? ev.data.inserted : ev.type === 'user/message' ? [ev.data] : null
      if (!Array.isArray(messages)) continue
      for (const message of messages) {
        const source = message?.source
        if (source?.kind !== 'user' && source?.kind !== 'user-rpc') continue
        const identity = typeof source.rpcId === 'string' ? `rpc:${source.rpcId}`
          : typeof message.id === 'string' ? `id:${message.id}` : null
        if (inInbox && !identity) continue
        const content = message.content
        const text = Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
          : typeof content === 'string' ? content : content?.text
        if (typeof text !== 'string' || !text) continue
        const entry = truncateEntry(text)
        if (identity && byIdentity.has(identity)) {
          // A later admission or queue edit can carry the final text for this
          // submission. Keep its original send position and avoid duplicates.
          history[byIdentity.get(identity)] = entry
        } else {
          if (identity) byIdentity.set(identity, history.length)
          history.push(entry)
        }
      }
    }
  } catch {
    // The slow path failed; fall back to whatever the caches still hold so a
    // transient query error does not wipe the recall list.
    const fallback = cacheGet(sessionId) ?? diskCache.sessions[sessionId]?.history
    if (fallback !== undefined) {
      return { history: capHistory(fallback), limit: historyLimit }
    }
    return { history: [], limit: historyLimit }
  }

  // A replay already in flight may finish after the deletion evicted caches.
  if (deletedSessions.has(sessionId)) return { history: [], limit: historyLimit }
  const capped = capHistory(history)
  cacheSet(sessionId, capped)
  if (!disableDiskCache) {
    diskCache.sessions[sessionId] = { ts: Date.now(), history: capped, limit: historyLimit }
    scheduleSaveDiskCache()
  }
  return { history: capped, limit: historyLimit }
}

// Force-refresh throttle: `refresh=1` replays the whole session log (seconds on
// large logs). At most one forced replay per session per window; throttled calls
// fall back to the cached path and report `throttled: true` so the client can
// keep its pending entry visible instead of spinning.
const FORCE_MIN_INTERVAL_MS = 2000
const lastForceAt = new Map() // sessionId -> timestamp ms
/** Bound the throttle table the same way as the caches (oldest evicted first). */
const MAX_FORCE_ENTRIES = 256
function noteForceAt(sessionId, now) {
  lastForceAt.set(sessionId, now)
  if (lastForceAt.size > MAX_FORCE_ENTRIES) {
    // Map preserves insertion order: delete oldest until back under budget.
    // A re-set key moves to the tail, so hot sessions survive.
    const overflow = lastForceAt.size - MAX_FORCE_ENTRIES
    let n = 0
    for (const k of lastForceAt.keys()) {
      if (n++ >= overflow) break
      lastForceAt.delete(k)
    }
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function isValidSessionId(value) {
  // Allowlist: alphanumerics plus _ - : — covers UUID-style ids while rejecting
  // path separators, dots (.. traversal), whitespace and control chars.
  // If DSH ever mints ids outside this set, extend here (and keep / \ . out).
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 240
    && /^[A-Za-z0-9_:\-]+$/.test(value)
}

function readQuerySessionId(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const value = url.searchParams.get('sessionId')
    return isValidSessionId(value) ? value : undefined
  } catch {
    return undefined
  }
}

function readQueryRefresh(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    return url.searchParams.get('refresh') === '1'
  } catch {
    return false
  }
}

// Read routes carry sensitive user text. They cause no state change, so they do
// not require the custom header — but they DO require an empty-or-same-origin
// Origin, so a future CORS change upstream cannot turn them into a
// cross-site read oracle (DNS-rebinding style).
function isOriginSafe(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const o = new URL(origin)
    const proto = (req.socket && req.socket.encrypted) ? 'https:' : 'http:'
    return o.protocol === proto && o.host === (req.headers.host || '')
  } catch {
    return false
  }
}

// Archive is a state-changing route served without auth on localhost. Browsers
// can send "simple" cross-site POSTs (no CORS preflight) at any local port while
// a malicious page is open, so the route requires BOTH:
//   1. the custom header `x-dsh-csrf: 1` — a cross-site form/simple-POST cannot
//      carry it, and adding it forces a CORS preflight this server never
//      satisfies, so the browser blocks the real request;
//   2. an Origin that either is absent (in-process callers, curl) or whose
//      host matches the request's own Host header (same-origin fetch).
function isCsrfSafe(req) {
  if (req.headers['x-dsh-csrf'] !== '1') return false
  return isOriginSafe(req)
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  return JSON.parse(text)
}

// ---------------------------------------------------------------------------
// Permanent local deletion (0.1.8+)
// ---------------------------------------------------------------------------

// Canonical immutable generations: v0 keeps its unversioned name, while
// later versions use positive integers without leading zeroes.
const SESSION_ARTIFACT_RE = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/

class UnsafeSessionArtifactError extends Error {
  constructor(cause, message) {
    super(message)
    this.name = 'UnsafeSessionArtifactError'
    this.reason = 'unsafe_artifact'
    this.cause = cause
  }
}

function samePath(a, b) {
  return process.platform === 'win32'
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b)
}

async function lstatIfPresent(path) {
  try { return await lstat(path) } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
}

class SessionLiveError extends Error {
  constructor(sessionId, reason) {
    super(`cannot delete busy session '${sessionId}': wait until its running turn/background jobs finish`)
    this.name = 'SessionLiveError'
    this.sessionId = sessionId
    // Machine-readable busy cause, echoed in the 409 body so the client can
    // tell "generating" from "background jobs": 'running' | 'jobs' | 'busy'.
    this.reason = reason || 'busy'
  }
}

class SessionNotFoundError extends Error {
  constructor(sessionId) {
    super(`session not found: '${sessionId}'`)
    this.name = 'SessionNotFoundError'
    this.sessionId = sessionId
  }
}

function evictPluginCaches(sessionId) {
  try { historyCache.delete(sessionId) } catch {}
  try {
    if (diskCache && diskCache.sessions && diskCache.sessions[sessionId]) {
      delete diskCache.sessions[sessionId]
      scheduleSaveDiskCache()
    }
  } catch {}
  try { lastForceAt.delete(sessionId) } catch {}
}

/**
 * Best-effort workspace cleanup after the log file is gone (0.1.9+).
 *
 * File removal alone leaves a ghost row: the workspace record still accounts
 * the id and the client session list still holds the summary, so the leftover
 * row stays clickable and opening it fails with "session not found".
 * Publish catalog removal before detaching membership, so the Workspace feed
 * cannot move the row into Ungrouped first. An archive is still visible in
 * DSH's archive views, so clear archive and pin markers instead of adding one.
 * Cleanup is best-effort once the file is gone.
 */
// DSH may retain an idle Agent after its files have been removed. Keep its
// catalog ID retired for this Host lifetime, including across Client reloads.
const deletedSessions = new Set()

async function cleanupWorkspaceAfterDelete(ctx, sessionId) {
  deletedSessions.add(sessionId)
  evictPluginCaches(sessionId)
  try { ctx.emit('api-session/removed', sessionId) } catch {}
  try {
    let registry = null
    try { registry = ctx.workspaceRegistry ?? null } catch { registry = null }
    if (!registry) {
      try { registry = ctx.get('workspaceRegistry') ?? null } catch { registry = null }
    }
    if (!registry) return
    try {
      let list = typeof registry.list === 'function' ? registry.list() : []
      // list() may be sync or async depending on host version — await a
      // thenable so an async registry does not silently skip every detach
      // (a Promise is not iterable; without this the ghost row comes back).
      if (list && typeof list.then === 'function') {
        try { list = await list } catch { list = [] }
      }
      for (const ws of list || []) {
        try {
          // detachSession is idempotent (no-op when not accounted).
          if (ws && typeof ws.detachSession === 'function') {
            await ws.detachSession(sessionId)
          }
        } catch {}
      }
    } catch {}
    try { await registry.unpinSession?.(sessionId) } catch {}
    try { await registry.unarchiveSession?.(sessionId) } catch {}
  } catch {}
}

/**
 * Idle-vs-busy probe for one session's agent (0.1.11+).
 *
 * Old rule ("any mounted agent → 409") blocked nearly everything: merely
 * *viewing* a session mounts its agent and the mount lingers after the turn
 * finishes, so even the idle current session could never be deleted. New
 * rule: only a session that is actually doing work refuses deletion —
 *   - agent.status === 'running' (a turn is in flight; the loop publishes
 *     exactly 'idle' | 'running'), or
 *   - the `jobs` service lists a non-terminal job for it (background work).
 * A mounted-but-idle agent with no active jobs is deletable: the caller
 * flushes its write-behind queue first, so no buffered tail is lost.
 *
 * Fail-closed wherever the shape is unknown: an unreadable agent status, an
 * unlisted status string, or (when there is no agents service at all) any
 * resident session all count as busy — a destructive rm must never race an
 * unverifiable writer.
 *
 * @returns {null | { reason: 'running' | 'jobs' | 'busy' }} null when deletable.
 */
function agentBusyReason(ctx, sessionId) {
  let agentsService = null
  try { agentsService = ctx.get('agents') } catch { agentsService = null }
  if (!agentsService || typeof agentsService.get !== 'function') return null
  let agent = null
  try { agent = agentsService.get(sessionId) } catch { agent = null }
  // Both null and undefined count as absent (some hosts report null).
  if (agent == null) return null
  let status = null
  try { status = agent.status } catch { status = null }
  if (status === 'running') return { reason: 'running' }
  if (status !== 'idle') return { reason: 'busy' }
  // Idle mount: background jobs are the remaining writer risk. jobs.list(agent)
  // returns this session's jobs (plus rare global unowned ones — blocking on
  // those too is the conservative choice for a destructive op, mirroring what
  // the first-party session controller broadcasts per session).
  try {
    const jobsSvc = ctx.get('jobs')
    if (jobsSvc && typeof jobsSvc.list === 'function') {
      let list = null
      try { list = jobsSvc.list(agent) } catch { list = null }
      if (Array.isArray(list)) {
        for (const j of list) {
          const st = j && j.status
          // Mirror dsh-jobs-local isTerminal: completed/killed/failed are
          // done; anything else (running/stopping/unknown) fails closed.
          if (st !== 'completed' && st !== 'killed' && st !== 'failed') {
            return { reason: 'jobs' }
          }
        }
      }
    }
  } catch {
    // jobs lookup failing → ignore here; the post-flush re-check below still
    // guards the rm against a turn that starts concurrently.
  }
  return null
}

/**
 * Permanently delete one session's local log directory AND remove it from
 * the workspace catalog.
 *
 * Liveness is busy-based (0.1.11+), because merely *viewing* a session mounts
 * its agent and the mount lingers after the turn finishes — gating on
 * "mounted" blocked nearly everything, including the idle current session.
 * Instead:
 *   1. agent mounted AND busy (`status === 'running'` → a turn is in flight,
 *      or the `jobs` service lists a non-terminal job → background work) →
 *      refuse 409 with reason 'running'/'jobs' (see agentBusyReason).
 *   2. mounted but idle with no active jobs → drain the write-behind queue
 *      via the store-owned `flush(session)` checkpoint, re-check busyness
 *      once (another tab may have started a turn while we were flushing),
 *      then delete. (A turn starting between the final gate and rm stays a
 *      narrow documented race.)
 *   3. cold session (no agent) → delete directly.
 * When the `agents` service is absent (unknown host), fall back to the strict
 * rule: any resident session refuses with 409, since idle-vs-running cannot
 * be told apart. "Absent" means a null/undefined service value (0.1.10+);
 * an unreadable agent shape fails closed (busy).
 *
 * Resolve the backend-owned artifact from the persistence snapshot or the
 * legacy locator. Validate the session directory and all canonical log files,
 * remove those files, then publish removal and clean workspace metadata.
 * Prune the session directory only if it is empty. Attachments are preserved.
 *
 * Deleting the currently viewed idle session is allowed, but its in-memory
 * agent/session objects outlive the file (no public API unmounts them):
 * sending another message in that same view would recreate the log file.
 * The client therefore warns when the target is the current session and
 * advises switching away right after deletion.
 *
 * @returns {{ path: string }} the removed artifact path (for logging only;
 *   never echoed to the client verbatim beyond basename).
 */
async function deleteSessionLocally(ctx, sessionId) {
  // 1. Busy guard (0.1.11+: only a *working* session refuses — running turn
  // or active background jobs. An idle-mounted agent, including the currently
  // viewed session at rest, is deletable after a flush).
  let agentsService = null
  try { agentsService = ctx.get('agents') } catch { agentsService = null }
  if (agentsService && typeof agentsService.get === 'function') {
    const busy = agentBusyReason(ctx, sessionId)
    if (busy) throw new SessionLiveError(sessionId, busy.reason)
  } else {
    // Unknown host without an agents service: stay strict — any resident
    // session refuses, rather than risk deleting under a hidden writer.
    try {
      const live = ctx.get('sessions')?.get(sessionId)
      if (live != null) throw new SessionLiveError(sessionId, 'busy')
    } catch (e) {
      if (e instanceof SessionLiveError) throw e
      // ctx.get failing means "no live store" — treat as not-live, continue.
    }
  }

  // 2. Resident-but-idle: drain the persistence write-behind queue through
  // the store-owned flush checkpoint before rm, so buffered tail events are
  // not lost to the void (and a half-flushed file is never left behind).
  try {
    const store = ctx.get('sessions')
    const liveSession = store?.get?.(sessionId)
    if (liveSession != null && store && typeof store.flush === 'function') {
      try { await store.flush(liveSession) } catch {}
    }
  } catch {
    // best effort only — rm is still attempted below.
  }

  // 2b. Re-check busyness AFTER the flush with the same probe: another tab
  // may have started a turn (or a job) while we were flushing/resolving the
  // header. Cheap second gate narrows the documented race to the rm itself.
  try {
    const agentsAgain = ctx.get('agents')
    if (agentsAgain && typeof agentsAgain.get === 'function') {
      const busyAgain = agentBusyReason(ctx, sessionId)
      if (busyAgain) throw new SessionLiveError(sessionId, busyAgain.reason)
    }
  } catch (e) {
    if (e instanceof SessionLiveError) throw e
    // ctx.get failing → no agents service to re-check; continue.
  }

  // 3. Prefer the selected persisted snapshot's public location. Newer DSH
  // releases retain historical generations and locate(header) (legacy API)
  // may derive the current filename rather than the file actually on disk.
  const persistence = ctx.get('sessionPersistence')
  let header = null
  let location = null
  if (persistence && typeof persistence.stat === 'function') {
    const snapshot = await persistence.stat(sessionId)
    if (snapshot && snapshot.header && snapshot.header.id === sessionId) {
      header = snapshot.header
      location = snapshot.location || null
    }
  }
  if (!header && persistence && typeof persistence.list === 'function') {
    try {
      const entries = await persistence.list()
      for (const entry of entries || []) {
        const h = entry && (entry.header || entry)
        if (h && h.id === sessionId) {
          header = h
          location = entry.location || null
          break
        }
      }
    } catch {
      // Older hosts may only provide query headers; keep that fallback.
    }
  }
  if (!header) {
    try {
      const sessions = await ctx.sessionQuery.listSessions()
      for (const rec of sessions || []) {
        const h = rec && rec.header
        if (h && h.id === sessionId) { header = h; break }
      }
    } catch {
      throw new Error(`cannot resolve session '${sessionId}': session listing unavailable`)
    }
  }
  if (!header) {
    try { await cleanupWorkspaceAfterDelete(ctx, sessionId) } catch {}
    throw new SessionNotFoundError(sessionId)
  }

  if (location && location.kind !== 'jsonl') {
    throw new Error('session persistence backend is unavailable: cannot locate session file')
  }
  if (!location) {
    if (!persistence || typeof persistence.locate !== 'function') {
      throw new Error('session persistence backend is unavailable: cannot locate session file')
    }
    try { location = persistence.locate(header) } catch { location = null }
  }
  const artifactPath = location && location.path
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(`cannot locate session file for '${sessionId}'`)
  }

  // 4. Validate the backend-owned path and every candidate BEFORE any removal.
  // Never broaden deletion to an entire directory: unrelated artifacts survive.
  const normalizedArtifact = normalize(artifactPath)
  const base = basename(normalizedArtifact)
  if (!isAbsolute(normalizedArtifact)) {
    throw new UnsafeSessionArtifactError('relative_path', 'session artifact path must be absolute')
  }
  if (!SESSION_ARTIFACT_RE.test(base)) {
    throw new UnsafeSessionArtifactError('filename', `unexpected session artifact filename: '${base}'`)
  }
  const sessionDir = dirname(normalizedArtifact)
  if (!sessionDir || sessionDir === dirname(sessionDir)) {
    throw new UnsafeSessionArtifactError('filesystem_root', 'session directory is at filesystem root')
  }
  if (basename(sessionDir) !== sessionId) {
    throw new UnsafeSessionArtifactError('session_directory', 'session directory does not match session id')
  }
  if (samePath(sessionDir, homedir()) || samePath(sessionDir, DSH_HOME) ||
    samePath(sessionDir, join(DSH_HOME, sep))) {
    throw new UnsafeSessionArtifactError('protected_root', 'session directory is at home/config root')
  }
  const dirStat = await lstatIfPresent(sessionDir)
  const realDir = dirStat ? await realpath(sessionDir) : null
  const expectedDir = dirStat ? join(await realpath(dirname(sessionDir)), basename(sessionDir)) : null
  // Compare resolved locations too: Windows junctions (and filesystem wrappers)
  // can report a directory rather than isSymbolicLink() for a redirected path.
  if (dirStat && (dirStat.isSymbolicLink() || !samePath(realDir, expectedDir))) {
    throw new UnsafeSessionArtifactError('symlink_directory', 'session directory is a symlink')
  }
  if (dirStat && !dirStat.isDirectory()) {
    throw new UnsafeSessionArtifactError('session_directory', 'session directory is not a directory')
  }
  const sibling = base.endsWith('.zstd') ? base.slice(0, -'.zstd'.length) : base + '.zstd'
  const names = dirStat ? await readdir(sessionDir) : []
  // Retained predecessors are still discoverable by DSH after a restart.
  // Include all canonical generations (and both encodings), or deletion of
  // only the selected vN artifact would let the old session reappear.
  const candidates = new Set([base, sibling, ...names.filter(name => SESSION_ARTIFACT_RE.test(name))])
  const artifacts = []
  for (const name of candidates) {
    const path = join(sessionDir, name)
    const info = await lstatIfPresent(path)
    if (!info) continue
    if (info.isSymbolicLink() || !samePath(await realpath(path), join(realDir, name))) {
      throw new UnsafeSessionArtifactError('symlink_artifact', 'session artifact is a symlink')
    }
    if (!info.isFile()) {
      throw new UnsafeSessionArtifactError('artifact_type', 'session artifact is not a regular file')
    }
    artifacts.push(path)
  }
  if (!artifacts.length) {
    try { await cleanupWorkspaceAfterDelete(ctx, sessionId) } catch {}
    throw new SessionNotFoundError(sessionId)
  }

  // 5. Remove only the fully preflighted files. I/O failures must surface as
  // failures, rather than hiding a session whose log could not be removed.
  for (const path of artifacts) await rm(path, { force: true })
  try {
    const rest = await readdir(sessionDir)
    if (rest.length === 0) await rmdir(sessionDir)
  } catch {}

  await cleanupWorkspaceAfterDelete(ctx, sessionId)
  return { path: normalizedArtifact }
}

export function apply(ctx) {
  ctx.effect(
    () => {
      const offHistory = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_HISTORY,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
            if (!isOriginSafe(req)) return sendJson(res, 403, { error: 'origin check failed' })
            const sessionId = readQuerySessionId(req)
            if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
            if (deletedSessions.has(sessionId)) return sendJson(res, 404, { error: 'session not found' })
            let force = readQueryRefresh(req)
            let throttled = false
            if (force) {
              const now = Date.now()
              const last = lastForceAt.get(sessionId) || 0
              if (now - last < FORCE_MIN_INTERVAL_MS) {
                force = false
                throttled = true
              } else {
                noteForceAt(sessionId, now)
              }
            }
            const result = await readInputHistory(ctx, sessionId, force)
            sendJson(res, 200, { history: result.history, limit: result.limit, throttled })
          } catch {
            sendJson(res, 500, { error: 'history unavailable' })
          }
        },
      })

      const offDeleted = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_DELETED,
        handler(req, res) {
          if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
          if (!isOriginSafe(req)) return sendJson(res, 403, { error: 'origin check failed' })
          sendJson(res, 200, { ids: [...deletedSessions] })
        },
      })

      const offSessions = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSIONS,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
            if (!isOriginSafe(req)) return sendJson(res, 403, { error: 'origin check failed' })
            const sessions = await ctx.sessionQuery.listSessions()
            // Hide archived ids: the workspace UI
            // filters them everywhere, and the title fallback must never
            // resurrect a deleted row via a name match.
            let archivedSet = null
            try {
              let registry = null
              try { registry = ctx.workspaceRegistry ?? null } catch { registry = null }
              if (!registry) {
                try { registry = ctx.get('workspaceRegistry') ?? null } catch { registry = null }
              }
              const arr = registry ? registry.archivedSessionIds : null
              if (Array.isArray(arr)) archivedSet = new Set(arr.map(String))
            } catch {}
            const ids = []
            for (const rec of sessions) {
              const id = rec && rec.header ? rec.header.id : undefined
              if (typeof id !== 'string' || !id) continue
              if (deletedSessions.has(id) || archivedSet?.has(id)) continue
              ids.push(id)
            }
            // Bounded concurrency: avoid N sequential disk reads (titles) while
            // not stampeding the session store with unbounded parallelism.
            const CONCURRENCY = 8
            const result = new Array(ids.length)
            let cursor = 0
            async function worker() {
              while (true) {
                const i = cursor++
                if (i >= ids.length) return
                const id = ids[i]
                let title
                try {
                  const t = await ctx.sessionQuery.readTitle(id)
                  title = t && t.title ? t.title : undefined
                } catch {}
                result[i] = { id, title: title || String(id) }
              }
            }
            const workers = []
            for (let w = 0; w < Math.min(CONCURRENCY, ids.length); w++) workers.push(worker())
            await Promise.all(workers)
            sendJson(res, 200, { sessions: result })
          } catch {
            sendJson(res, 500, { error: 'sessions unavailable' })
          }
        },
      })

      async function handleDelete(req, res) {
        try {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          if (!isCsrfSafe(req)) return sendJson(res, 403, { error: 'csrf check failed' })
          let body
          try {
            body = await readJsonBody(req)
          } catch {
            return sendJson(res, 400, { error: 'invalid body' })
          }
          const sessionId =
            body && isValidSessionId(body.sessionId)
              ? body.sessionId
              : undefined
          if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
          try {
            await deleteSessionLocally(ctx, sessionId)
          } catch (e) {
            if (e instanceof SessionLiveError) {
              return sendJson(res, 409, { error: 'session is busy: wait for its running turn/background jobs to finish', reason: e.reason || 'busy' })
            }
            if (e instanceof SessionNotFoundError) {
              return sendJson(res, 404, { error: 'session not found' })
            }
            if (e instanceof UnsafeSessionArtifactError) {
              return sendJson(res, 422, { error: e.message, reason: e.reason, cause: e.cause })
            }
            const msg = String((e && e.message) || e || '')
            if (/not found|no such|unknown session/i.test(msg)) {
              return sendJson(res, 404, { error: 'session not found' })
            }
            if (/persistence backend is unavailable|cannot locate session file/i.test(msg)) {
              return sendJson(res, 501, { error: 'delete unavailable for this backend' })
            }
            throw e
          }
          sendJson(res, 200, { success: true, deleted: true })
        } catch {
          sendJson(res, 500, { error: 'delete failed' })
        }
      }

      // Canonical route + legacy alias. Both are PERMANENT local deletion
      // since 0.1.8 (see deleteSessionLocally); the old /archive path is kept
      // only so already-installed 0.1.6/0.1.7 clients keep working — and they
      // now delete too, which README/CHANGELOG call out explicitly.
      const offDelete = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_DELETE,
        handler: handleDelete,
      })

      const offArchive = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_ARCHIVE,
        handler: handleDelete,
      })

      return () => {
        offHistory()
        offSessions()
        offDeleted()
        offDelete()
        offArchive()
        clearSaveTimer()
        historyCache.clear()
        lastForceAt.clear()
      }
    },
    'dsh-session-plugin: routes',
  )
}