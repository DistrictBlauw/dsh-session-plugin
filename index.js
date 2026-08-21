// Host half of @heeweelee/dsh-session-plugin.
//
// Ported 1:1 from the dynamic Cordis plugin `sess-7/pkg-9`
// ("Session Input History + Archive") with one architectural change: the
// dynamic runtime's `harness.handle(...)` / `host.call(...)` private RPC is
// replaced by plain JSON routes on the Host `webServer` service, which the
// Client half fetches from the same origin. Session reading and archiving share
// the exact same Host services the dynamic plugin used (`sessionQuery`,
// `workspaceRegistry`).

export const name = 'dsh-session-plugin'
export const inject = ['sessionQuery', 'workspaceRegistry', 'webServer']

const ROUTE_HISTORY = '/api/dsh-session-plugin/history'
const ROUTE_SESSIONS = '/api/dsh-session-plugin/sessions'
const ROUTE_ARCHIVE = '/api/dsh-session-plugin/archive'

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readQuerySessionId(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const value = url.searchParams.get('sessionId')
    return typeof value === 'string' && value.length > 0 && value.length <= 240
      ? value
      : undefined
  } catch {
    return undefined
  }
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

async function readInputHistory(ctx, sessionId) {
  let events = []
  try {
    const snap = await ctx.sessionQuery.readSession(sessionId)
    events = (snap && Array.isArray(snap) ? snap : (snap && snap.events)) || []
  } catch {
    return []
  }
  const history = []
  for (const ev of events) {
    if (!ev || ev.type !== 'user/message' || !ev.data) continue
    const src = ev.data.source
    if (!src || src.kind !== 'user') continue
    let text = ''
    const content = ev.data.content
    if (Array.isArray(content)) {
      text = content.map((c) => (c && c.text ? c.text : '')).join('')
    } else if (typeof content === 'string') {
      text = content
    } else if (content && typeof content.text === 'string') {
      text = content.text
    }
    if (text) history.push(text)
  }
  return history
}

export function apply(ctx) {
  ctx.effect(
    () => {
      const offHistory = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_HISTORY,
        handler: async (req, res) => {
          try {
            const sessionId = readQuerySessionId(req)
            if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
            const history = await readInputHistory(ctx, sessionId)
            sendJson(res, 200, { history })
          } catch {
            sendJson(res, 500, { error: 'history unavailable' })
          }
        },
      })

      const offSessions = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSIONS,
        handler: async (_req, res) => {
          try {
            const sessions = await ctx.sessionQuery.listSessions()
            const result = []
            for (const rec of sessions) {
              const id = rec && rec.header ? rec.header.id : undefined
              if (!id) continue
              let title
              try {
                const t = await ctx.sessionQuery.readTitle(id)
                title = t && t.title ? t.title : undefined
              } catch {}
              result.push({ id, title: title || String(id) })
            }
            sendJson(res, 200, { sessions: result })
          } catch {
            sendJson(res, 500, { error: 'sessions unavailable' })
          }
        },
      })

      const offArchive = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_ARCHIVE,
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
            let body
            try {
              body = await readJsonBody(req)
            } catch {
              return sendJson(res, 400, { error: 'invalid body' })
            }
            const sessionId =
              body && typeof body.sessionId === 'string'
                && body.sessionId.length > 0 && body.sessionId.length <= 240
                ? body.sessionId
                : undefined
            if (!sessionId) return sendJson(res, 400, { error: 'missing sessionId' })
            await ctx.workspaceRegistry.archiveSession(sessionId)
            sendJson(res, 200, { success: true })
          } catch {
            sendJson(res, 500, { error: 'archive failed' })
          }
        },
      })

      return () => {
        offHistory()
        offSessions()
        offArchive()
      }
    },
    'dsh-session-plugin: routes',
  )
}