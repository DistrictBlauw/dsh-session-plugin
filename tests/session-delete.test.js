import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, lstat, symlink, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import test, { after } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'dsh-session-plugin-delete-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = join(root, 'config')
await mkdir(process.env.DSH_HOME)
await writeFile(join(process.env.DSH_HOME, 'dsh-session-plugin.json'), '{"disableDiskCache":true}')
const { apply } = await import('../index.js')
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

after(async () => {
  // Never let cleanup escape the uniquely owned directory created above.
  assert.equal(dirname(resolve(root)), resolve(tmpdir()))
  assert.ok(basename(root).startsWith('dsh-session-plugin-delete-'))
  await rm(root, { recursive: true, force: true })
})

async function fixture(t, { primary = 'session.v4.jsonl.zstd', snapshot = false, running = false, jobs = [], live = false } = {}) {
  const owned = await mkdtemp(join(root, 'case-'))
  const id = basename(owned)
  const dir = join(owned, 'workspace', id)
  await mkdir(dir, { recursive: true })
  const header = { id, cwd: owned }
  const calls = []
  const services = {
    agents: { get: () => running ? { status: 'running' } : live ? { status: 'idle' } : null },
    jobs: { list: () => jobs },
    sessions: { get: () => live ? { header } : null, flush: async () => { calls.push('flush') } },
    sessionPersistence: {
      list: async () => snapshot ? [{ header, location: { kind: 'jsonl', path: join(dir, primary) } }] : [header],
      locate: () => ({ path: join(dir, primary) }),
    },
  }
  const routes = new Map()
  const disposers = []
  const ctx = {
    get: name => services[name],
    emit(event, value) { calls.push([event, value]) },
    sessionQuery: { listSessions: async () => [{ header }] },
    workspaceRegistry: {
      list: async () => [{ detachSession: async value => { calls.push(['detach', value]) } }],
      archiveSession: async value => { calls.push(['archive', value]) },
      unarchiveSession: async value => { calls.push(['unarchive', value]) },
      unpinSession: async value => { calls.push(['unpin', value]) },
    },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    effect(fn) { disposers.push(fn()) },
  }
  apply(ctx)
  t.after(() => { for (const dispose of disposers) dispose() })
  async function request({ route = 'delete', method = 'POST', csrf = true, body = { sessionId: id } } = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.headers = { host: 'localhost', ...(csrf ? { 'x-dsh-csrf': '1' } : {}) }
    req.method = method
    req.url = '/api/dsh-session-plugin/' + route + '?sessionId=' + id
    req.socket = {}
    let response
    const res = { statusCode: 0, setHeader() {}, end(value) { response = JSON.parse(value) } }
    await routes.get('/api/dsh-session-plugin/' + route)(req, res)
    return { status: res.statusCode, body: response }
  }
  return {
    dir, id, services, calls, ctx, request,
    put: (name, value = name) => writeFile(join(dir, name), value),
    read: name => readFile(join(dir, name), 'utf8'),
    absent: name => assert.rejects(lstat(join(dir, name)), { code: 'ENOENT' }),
  }
}

for (const primary of ['session.jsonl', 'session.jsonl.zstd', 'session.v4.jsonl', 'session.v4.jsonl.zstd', 'session.v12.jsonl.zstd']) {
  test(`delete accepts ${primary} and removes its compression counterpart`, async t => {
    const f = await fixture(t, { primary })
    const sibling = primary.endsWith('.zstd') ? primary.slice(0, -5) : primary + '.zstd'
    await f.put(primary)
    await f.put(sibling)
    assert.equal((await f.request()).status, 200)
    await f.absent(primary)
    await f.absent(sibling)
    assert.deepEqual(f.calls, [['api-session/removed', f.id], ['detach', f.id], ['unpin', f.id], ['unarchive', f.id]])
  })
}

test('a deleted live session is excluded from plugin history and listing after removal', async t => {
  const f = await fixture(t, { live: true })
  await f.put('session.v4.jsonl.zstd')
  assert.equal((await f.request()).status, 200)
  assert.deepEqual((await f.request({ route: 'sessions', method: 'GET' })).body.sessions, [])
  assert.equal((await f.request({ route: 'history', method: 'GET' })).status, 404)
  assert.ok((await f.request({ route: 'deleted', method: 'GET' })).body.ids.includes(f.id))
  assert.equal((await f.request({ route: 'deleted' })).status, 405)
})

test('history includes accepted prompts that never reached the model and deduplicates admitted messages', async t => {
  const f = await fixture(t)
  const message = (id, text, kind = 'user', rpcId = id) => ({ id, content: [{ text }], source: { kind, rpcId } })
  const failed = message('failed', 'failed before model admission')
  const accepted = message('accepted', 'submitted text')
  const repeat = message('repeat', 'final text')
  f.ctx.sessionQuery.readSession = async () => ({ events: [
    { type: 'user/message', data: { source: { kind: 'user' }, content: 'legacy' } },
    { type: 'agent/inbox/spliced', data: { inserted: [failed, accepted, message('system', 'ignored', 'system')] } },
    { type: 'user/message', data: message('different-id', 'final text', 'user', 'accepted') },
    { type: 'agent/inbox/spliced', data: { inserted: [repeat] } },
    { type: 'agent/inbox/spliced', data: { inserted: [] } },
  ] })
  const response = await f.request({ route: 'history', method: 'GET' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.history, ['legacy', 'failed before model admission', 'final text', 'final text'])
})

test('delete removes retained generations so old logs cannot reappear, preserving unrelated files', async t => {
  const f = await fixture(t)
  const logs = ['session.jsonl.zstd', 'session.v1.jsonl.zstd', 'session.v3.jsonl', 'session.v4.jsonl.zstd']
  const keep = ['attachment.png', 'session.lock', 'session.v4.jsonl.zstd.tmp', 'session.v04.jsonl', 'notes.jsonl']
  for (const name of [...logs, ...keep]) await f.put(name)
  assert.equal((await f.request()).status, 200)
  for (const name of logs) await f.absent(name)
  for (const name of keep) assert.equal(await f.read(name), name)
})

test('delete still removes a same-version sibling when the located file is absent', async t => {
  const f = await fixture(t)
  await f.put('session.v4.jsonl')
  assert.equal((await f.request()).status, 200)
  await f.absent('session.v4.jsonl')
})

test('snapshot location works without the old private locate API', async t => {
  const f = await fixture(t, { snapshot: true })
  delete f.services.sessionPersistence.locate
  f.ctx.sessionQuery.listSessions = async () => { throw new Error('snapshot should suffice') }
  await f.put('session.v4.jsonl.zstd')
  assert.equal((await f.request()).status, 200)
  await f.absent('session.v4.jsonl.zstd')
})

test('snapshot stat location selects the actual historical generation', async t => {
  const f = await fixture(t)
  f.services.sessionPersistence.stat = async () => ({ header: { id: f.id }, location: { kind: 'jsonl', path: join(f.dir, 'session.v3.jsonl.zstd') } })
  f.services.sessionPersistence.locate = () => { throw new Error('must use selected snapshot') }
  await f.put('session.v3.jsonl.zstd')
  assert.equal((await f.request()).status, 200)
  await f.absent('session.v3.jsonl.zstd')
})

for (const primary of ['notes.jsonl', 'session.v0.jsonl', 'session.v04.jsonl', 'session.v4.jsonl.zstd.tmp']) {
  test(`delete refuses unexpected artifact ${primary} with 422 and keeps files`, async t => {
    const f = await fixture(t, { primary })
    await f.put(primary)
    await f.put('session.jsonl')
    const response = await f.request()
    assert.equal(response.status, 422)
    assert.equal(response.body.reason, 'unsafe_artifact')
    assert.equal(response.body.cause, 'filename')
    assert.equal(await f.read(primary), primary)
    assert.equal(await f.read('session.jsonl'), 'session.jsonl')
    assert.deepEqual(f.calls, [])
  })
}

test('relative and foreign session directory paths are refused before deleting', async t => {
  const f = await fixture(t)
  await f.put('session.v4.jsonl.zstd')
  f.services.sessionPersistence.locate = () => ({ path: 'workspace/session-1/session.v4.jsonl.zstd' })
  assert.equal((await f.request()).status, 422)
  f.services.sessionPersistence.locate = () => ({ path: join(dirname(f.dir), 'someone-else', 'session.v4.jsonl.zstd') })
  const response = await f.request()
  assert.equal(response.status, 422)
  assert.equal(response.body.cause, 'session_directory')
  assert.equal(await f.read('session.v4.jsonl.zstd'), 'session.v4.jsonl.zstd')
})

test('a directory shaped like a log refuses all deletion', async t => {
  const f = await fixture(t)
  await f.put('session.v4.jsonl.zstd')
  await mkdir(join(f.dir, 'session.v1.jsonl'))
  const response = await f.request()
  assert.equal(response.status, 422)
  assert.equal(response.body.cause, 'artifact_type')
  assert.equal(await f.read('session.v4.jsonl.zstd'), 'session.v4.jsonl.zstd')
})

test('a symlinked retained artifact refuses all deletion and preserves its target', async t => {
  const f = await fixture(t)
  await f.put('session.v4.jsonl.zstd')
  const target = join(dirname(f.dir), 'keep-me')
  await mkdir(target)
  await writeFile(join(target, 'important'), 'keep')
  // Windows junctions need no symlink privilege; lstat still identifies them.
  await symlink(target, join(f.dir, 'session.v1.jsonl.zstd'), process.platform === 'win32' ? 'junction' : 'dir')
  const response = await f.request()
  assert.equal(response.status, 422)
  assert.equal(response.body.cause, 'symlink_artifact')
  assert.equal(await f.read('session.v4.jsonl.zstd'), 'session.v4.jsonl.zstd')
  assert.equal(await readFile(join(target, 'important'), 'utf8'), 'keep')
})

test('a symlinked session directory is refused', async t => {
  const f = await fixture(t)
  const target = join(dirname(f.dir), 'other-owner')
  await mkdir(target)
  await writeFile(join(target, 'session.v4.jsonl.zstd'), 'keep')
  // f.dir is the verified empty fixture directory, never a user path.
  assert.equal(basename(f.dir), f.id)
  assert.ok(resolve(f.dir).startsWith(root + (process.platform === 'win32' ? '\\' : '/')))
  await rmdir(f.dir)
  await symlink(target, f.dir, process.platform === 'win32' ? 'junction' : 'dir')
  const response = await f.request()
  assert.equal(response.status, 422)
  assert.equal(response.body.cause, 'symlink_directory')
  assert.equal(await readFile(join(target, 'session.v4.jsonl.zstd'), 'utf8'), 'keep')
})

test('busy sessions and background jobs still refuse deletion with specific reasons', async t => {
  for (const [options, reason] of [[{ running: true }, 'running'], [{ live: true, jobs: [{ status: 'running' }] }, 'jobs']]) {
    const f = await fixture(t, options)
    await f.put('session.v4.jsonl.zstd')
    const response = await f.request()
    assert.equal(response.status, 409)
    assert.equal(response.body.reason, reason)
    assert.equal(await f.read('session.v4.jsonl.zstd'), 'session.v4.jsonl.zstd')
  }
})

test('idle current session flushes before deletion and legacy archive uses the same checks', async t => {
  const f = await fixture(t, { live: true })
  await f.put('session.v4.jsonl.zstd')
  assert.equal((await f.request({ route: 'archive' })).status, 200)
  assert.equal(f.calls[0], 'flush')
  await f.absent('session.v4.jsonl.zstd')
})

test('missing files report 404 and CSRF/method validation still protects deletion', async t => {
  const f = await fixture(t)
  assert.equal((await f.request({ csrf: false })).status, 403)
  assert.equal((await f.request({ method: 'GET' })).status, 405)
  assert.equal((await f.request({ body: { sessionId: '../unsafe' } })).status, 400)
  assert.equal((await f.request()).status, 404)
})
