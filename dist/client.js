// Compiled Client half of @heeweelee/dsh-session-plugin.
//
// DSH loads each package's client entry (its `exports["./client"]`, declared by
// the `dsh.client` field) as a pre-bundled module through
// `window.__ModuleLoader__.load({ id, factory })`. This file is that bundle,
// hand-written against the same wire format the built-in plugins ship
// (`window.__ModuleLoader__.load` + a `require` factory).
//
// Ported 1:1 from `sess-7/pkg-9` with two changes:
//   1. `host.call(...)`          -> `fetch('/api/dsh-session-plugin/...')`
//   2. `ctx.get('slots')`        -> `ctx.slots` (inject: ['slots', 'timer'])
//
// Composer surface (0.1.6): DSH <= 0.1.0-rc.7 rendered the composer as a
// controlled `<textarea data-phase>`; DSH 2.0.4 replaced it with a shell-owned
// Lexical editor — `<div contenteditable role="textbox" data-composer-input
// data-phase>`. Every place that used to hard-code TEXTAREA now goes through
// `isComposerSurface` / `findComposerSurface`, which accept both shapes, so
// ↑/↓ keeps working before and after that migration.
window.__ModuleLoader__.load({
  id: '@heeweelee/dsh-session-plugin',
  factory: function (require) {
    var React = require('react')

    var BtnBase = {
      fontSize: '12px',
      cursor: 'pointer',
      background: 'transparent',
      borderRadius: '6px',
      color: 'inherit',
      lineHeight: '18px',
      padding: '0 6px',
      border: '1px solid rgba(140,140,160,.45)',
    }

    function api(path, init) {
      if (!init) init = {}
      init.headers = Object.assign({ 'x-dsh-csrf': '1' }, init.headers || {})
      return fetch(path, init).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.json()
      })
    }
    function historyOf(sessionId, force) {
      return api('/api/dsh-session-plugin/history?sessionId=' + encodeURIComponent(sessionId)
        + (force ? '&refresh=1' : ''))
        .then(function (d) { return { list: Array.isArray(d.history) ? d.history : [], limit: d.limit || 100 } })
    }
    function listSessionsApi() {
      return api('/api/dsh-session-plugin/sessions')
        .then(function (d) { return Array.isArray(d.sessions) ? d.sessions : [] })
    }
    function archiveApi(sessionId) {
      return api('/api/dsh-session-plugin/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId }),
      })
    }

    function apply(ctx) {
      var store = { toast: null, menu: null }
      var subs = []
      // Number used to identify toasts: only the toast that created the timer
      // may clear it, so consecutive toasts don't cut each other short.
      var toastSeq = 0
      function notify() {
        var s = subs.slice()
        for (var i = 0; i < s.length; i++) { try { s[i]() } catch (e) {} }
      }
      function setStore(p) {
        for (var k in p) store[k] = p[k]
        notify()
      }
      function subscribe(f) {
        subs.push(f)
        return function () {
          var i = subs.indexOf(f)
          if (i >= 0) subs.splice(i, 1)
        }
      }
      function toast(msg) {
        var id = ++toastSeq
        setStore({ toast: { msg: msg } })
        ctx.timeout(function () {
          if (store.toast && store.toast.id === id) setStore({ toast: null })
        }, 3000)
      }

      // Resolve the real session id behind a contextmenu on a workspace tree
      // row. Primary path: read the React internals of the treeitem element and
      // pull the record object the DSH workspace UI rendered the row from.
      // Verified against dsh-client-ui-workspace source: rows are rendered by
      // `SessionNodeItem({ node, ... })` and use `node.id` as the authoritative
      // sessionId (the row's own onClick/drag handlers capture node.id), so we
      // look for props.node.id first, then common alternates. The element's
      // `_owner` points straight at SessionNodeItem; an ancestor walk covers
      // wrapped trees. Fallback: DOM title + /sessions lookup, kept ONLY when
      // that lookup has exactly one match — ambiguous titles never archive a
      // guess.
      function resolveSessionId(el) {
        try {
          var fiberKey = null
          var ks = Object.keys(el)
          for (var i = 0; i < ks.length; i++) {
            if (ks[i].indexOf('__reactFiber$') === 0) { fiberKey = ks[i]; break }
          }
          if (!fiberKey) return null
          var f = el[fiberKey]
          var hops = []
          if (f && f._owner) hops.push(f._owner)
          for (var g = f; g && hops.length <= 31; g = g.return) hops.push(g)
          for (var j = 0; j < hops.length; j++) {
            var fib = hops[j]
            var p = fib ? fib.memoizedProps : null
            if (!p || typeof p !== 'object') continue
            var node = p.node
            if (node && typeof node.id === 'string' && node.id) return node.id
            var res = p.result
            if (res && typeof res.id === 'string' && res.id) return res.id
            var rec = p.session || p.record || p.item || p.data
            if (rec) {
              var hid = rec.header ? rec.header.id : undefined
              if (typeof hid === 'string' && hid) return hid
            }
          }
        } catch (e) { /* fall through to title matching */ }
        return null
      }

      function HistoryHook(props) {
        var historyRef = React.useRef([])
        var recallRef = React.useRef(null)
        var actionsRef = React.useRef(null)
        actionsRef.current = props.inputActions
        // recall window cap, reported by the host (configurable there)
        var limitRef = React.useRef(100)

        function capList(list) {
          var limit = limitRef.current || 100
          return list.length > limit ? list.slice(-limit) : list
        }

        var cancelledRef = React.useRef(false)

        // Two-layer history model (ghost-message fix): `confirmedRef` only ever
        // holds entries verified against the host session log; texts that were
        // merely TYPED then lost from the input box go to `pendingRef` first
        // ({text, t}) and are promoted only once a forced host refresh actually
        // sees them in the log. Entries neither seen nor refreshed away within
        // PENDING_TTL_MS are dropped — a hand-cleared draft therefore never
        // pollutes recall permanently, even when its text matches some older
        // confirmed message verbatim.
        var confirmedRef = React.useRef([])
        var pendingRef = React.useRef([])
        var refreshingRef = React.useRef(false)
        // Set when a programmatic clear is about to run as part of ↓ recall
        // navigation; one-time latch so the draft watcher treats that emptying
        // as an exit from recall, not as "user just sent this text".
        var suppressSendWatchRef = React.useRef(false)
        var PENDING_TTL_MS = 10000

        function rebuildHistory() {
          var texts = []
          for (var i = 0; i < pendingRef.current.length; i++) texts.push(pendingRef.current[i].text)
          historyRef.current = capList(confirmedRef.current.concat(texts))
        }

        // Fold a fresh host list into (confirmed, pending): a pending entry is
        // dropped once the host log contains its text (promoted into the
        // authoritative list) or once it ages past PENDING_TTL_MS. Membership
        // (value-based, not position-based) keeps this correct when the recall
        // window cap trims the head of both lists.
        function reconcile(hostList) {
          var p = pendingRef.current
          var now = Date.now()
          var remaining = []
          for (var i = 0; i < p.length; i++) {
            var seen = hostList.indexOf(p[i].text) !== -1
            var expired = (now - p[i].t) >= PENDING_TTL_MS
            if (!seen && !expired) remaining.push(p[i])
          }
          confirmedRef.current = hostList.slice()
          pendingRef.current = remaining
          return remaining.length
        }

        React.useEffect(function () {
          cancelledRef.current = false
          recallRef.current = null
          confirmedRef.current = []
          pendingRef.current = []
          historyRef.current = []
          var sid = props.sessionId
          if (!sid) { cancelledRef.current = true; return function () { cancelledRef.current = true } }
          // One bounded retry so a transient network blip at mount doesn't leave
          // the session with an empty recall list until the next send.
          function load(attempt) {
            historyOf(sid).then(function (d) {
              if (cancelledRef.current) return
              limitRef.current = d.limit || 100
              confirmedRef.current = capList(d.list)
              rebuildHistory()
            }).catch(function () {
              if (!cancelledRef.current && attempt < 2) {
                window.setTimeout(function () { load(attempt + 1) }, 1000 * (attempt + 1))
              }
            })
          }
          load(0)
          return function () { cancelledRef.current = true }
        }, [props.sessionId])

        var draft = props.useInput
          ? props.useInput(function (s) { return (s && s.draft) || '' })
          : ''
        var draftRef = React.useRef('')
        draftRef.current = draft
        React.useEffect(function () {
          if (draft === '') recallRef.current = null
        }, [draft])

        // Watch for draft emptying (message just sent, or input hand-cleared).
        // The typed text goes to `pendingRef` first; a debounced forced refresh
        // reconciles against the host log: only texts the log actually contains
        // become confirmed history. A slow host query can never make the newest
        // message vanish from recall (pending keeps it visible), and a
        // hand-cleared draft dies on the first reconciliation instead of living
        // forever in the local list.
        // A ↓-recall exit (terminal clear) is NOT a send: it sets the one-time
        // suppress latch before emptying, so the withdrawn text never re-enters
        // the history as a ghost duplicate.
        var prevDraftRef = React.useRef('')
        React.useEffect(function () {
          var prev = prevDraftRef.current
          prevDraftRef.current = draft
          if (prev === '' || draft !== '' || cancelledRef.current) return
          if (suppressSendWatchRef.current) {
            // Recall-navigation clear: just drop out of recall state quietly.
            suppressSendWatchRef.current = false
            recallRef.current = null
            return
          }
          // draft just went non-empty → '' : send or manual clear.
          pendingRef.current = pendingRef.current.concat([{ text: prev, t: Date.now() }])
          rebuildHistory()
          recallRef.current = null
          var sid = props.sessionId
          if (!sid) return
          var timer = window.setTimeout(function () {
            if (cancelledRef.current || refreshingRef.current) return
            refreshingRef.current = true
            // force=true re-folds the host log so the disk cache catches up
            historyOf(sid, true).then(function (d) {
              refreshingRef.current = false
              if (cancelledRef.current) return
              limitRef.current = d.limit || 100
              reconcile(capList(d.list))
              rebuildHistory()
              recallRef.current = null
            }).catch(function () { refreshingRef.current = false })
          }, 250)
          return function () { window.clearTimeout(timer) }
        }, [draft, props.sessionId])

        var doRecallRef = React.useRef(null)
        doRecallRef.current = function (dir) {
          var hist = historyRef.current || []
          if (!hist.length) {
            if (dir === 'up') toast('该会话还没有可回填的历史消息')
            return false
          }
          var actions = actionsRef.current
          if (!actions || !actions.setDraft) return false
          var cur = recallRef.current
          if (dir === 'up') {
            cur = (cur === null) ? hist.length - 1 : Math.max(0, cur - 1)
          } else {
            if (cur === null) return false
            cur = cur + 1
            if (cur >= hist.length) cur = null
          }
          recallRef.current = cur
          if (cur === null) {
            // Recall-terminal clear. Suppression flag BEFORE clearing: this is a
            // ↓-navigation exit, not a send — the draft watcher must not push the
            // withdrawn text into pending history (it would reappear as a ghost).
            suppressSendWatchRef.current = true
            programmaticClear()
          } else {
            programmaticSet(hist[cur])
          }
          return true
        }

        // Programmatic draft writes.
        //
        // Legacy shape (DSH <= 0.1.0-rc.7): a controlled <textarea data-phase>,
        // where a plain setDraft("") invoked from a capture-phase keydown outside
        // React's synthetic system occasionally did not reach the DOM. There we
        // verify the DOM value and, if needed, force-sync through the same channel
        // the browser uses for real user edits: the native value setter plus an
        // `input` event — the one path proven to always work (manual deletion).
        //
        // Current shape (DSH 2.0.4+): the composer is a shell-owned Lexical editor,
        // <div contenteditable role="textbox" data-composer-input data-phase>. It
        // has no `value`, and Lexical owns that DOM, so writing el.value or
        // dispatching a synthetic `input` on it would fight the editor. There
        // inputActions.setDraft() is authoritative on its own: it rewrites the
        // Lexical tree and already parks the caret at the end.
        //
        // NOTE: every helper here resolves inputActions via actionsRef itself; none
        // may reference a caller-local `actions` binding (that was the 0.1.4
        // ReferenceError regression that killed every ↑/↓ press).
        function isComposerSurface(el) {
          if (!el || !el.hasAttribute || !el.hasAttribute('data-phase')) return false
          if (el.tagName === 'TEXTAREA') return true
          // Lexical contenteditable host (2.0.4+). data-composer-input is the
          // primary marker; role="textbox" covers a renamed attribute.
          return el.tagName === 'DIV'
            && (el.hasAttribute('data-composer-input') || el.getAttribute('role') === 'textbox')
        }
        function isNativeTextarea(el) {
          return !!el && el.tagName === 'TEXTAREA'
        }
        function findComposerSurface() {
          try {
            var a = document.activeElement
            if (isComposerSurface(a)) return a
          } catch (e) {}
          try {
            return document.querySelector(
              'textarea[data-phase], div[data-composer-input][data-phase]')
          } catch (e) {
            return null
          }
        }
        function domForceWrite(el, text) {
          try {
            var proto = el.constructor && el.constructor.prototype
            var desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null
            var setter = desc && desc.set
            if (setter) setter.call(el, text)
            else el.value = text
            el.dispatchEvent(new Event('input', { bubbles: true }))
          } catch (e) { /* best effort; setDraft already attempted */ }
        }
        function programmaticSet(text) {
          var a = actionsRef.current
          if (!a || !a.setDraft) return false
          a.setDraft(text)
          Promise.resolve().then(function () {
            var t = findComposerSurface()
            if (!t) return
            // DOM verification only exists for the textarea shape; on the Lexical
            // surface setDraft already is the write, and re-reading .value would
            // read undefined and a forced write would desync the editor.
            if (isNativeTextarea(t)) {
              if (t.value !== text) domForceWrite(t, text)
              try { t.setSelectionRange(text.length, text.length) } catch (e) {}
            }
            // A recall started from the header button leaves focus on that button;
            // move it to the composer so the next ↑/↓ is handled there. When the
            // recall came from a keypress this is already focused, so it no-ops.
            try { if (t !== document.activeElement) t.focus() } catch (e) {}
          })
          return true
        }
        function programmaticClear() {
          var a = actionsRef.current
          if (!a || !a.setDraft) return false
          a.setDraft('')
          Promise.resolve().then(function () {
            var t = findComposerSurface()
            if (!t) return
            if (isNativeTextarea(t) && t.value !== '') domForceWrite(t, '')
          })
          return true
        }

        React.useEffect(function () {
          function onKey(e) {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
            // Accept both composer shapes (legacy <textarea> and the 2.0.4+
            // Lexical contenteditable div); see isComposerSurface above. Hard-
            // coding TEXTAREA here is what made every ↑/↓ press a silent no-op
            // once DSH 2.0.4 replaced the textarea composer.
            if (!isComposerSurface(document.activeElement)) return
            // Never steal arrows from an in-flight IME composition (the candidate
            // list uses them, and the draft may still read as empty mid-composition
            // on a contenteditable). keyCode 229 covers engines that do not set
            // isComposing on keydown.
            if (e.isComposing || e.keyCode === 229) return
            if (draftRef.current !== '' && recallRef.current === null) return
            if (!doRecallRef.current(e.key === 'ArrowUp' ? 'up' : 'down')) return
            e.preventDefault()
            e.stopPropagation()
          }
          document.addEventListener('keydown', onKey, true)
          return function () { document.removeEventListener('keydown', onKey, true) }
        }, [])

        return React.createElement('button', {
          type: 'button',
          title: '在输入框内按 ↑/↓ 回填此前发过的消息',
          style: BtnBase,
          onClick: function () { doRecallRef.current('up') },
        }, '↑ 历史')
      }

      function Overlay() {
        var v = React.useState(0)
        var force = v[1]
        React.useEffect(function () {
          return subscribe(function () { force(function (x) { return x + 1 }) })
        }, [])
        var t = store.toast
        var m = store.menu
        var children = []
        if (t) {
          children.push(React.createElement('div', { key: 'toast', style: {
            position: 'fixed', bottom: '28px', left: '50%', transform: 'translateX(-50%)',
            background: '#1e1e2e', color: '#e6e6ef', border: '1px solid #45475a', borderRadius: '8px',
            padding: '10px 18px', fontSize: '13px', zIndex: 10002, boxShadow: '0 4px 12px rgba(0,0,0,.4)',
            maxWidth: '70vw', pointerEvents: 'none',
          } }, t.msg))
        }
        if (m) {
          // Two-step archive: the first click only flips the menu item into a
          // "confirm?" row; the destructive call happens on the second click.
          var confirmItem = function () { setStore({ menu: Object.assign({}, m, { confirm: true }) }) }
          var doArchive = function () {
            var sid = m.sid
            setStore({ menu: null })
            if (!sid) return
            toast('正在删除该会话…')
            archiveApi(sid).then(function () {
              toast('已删除，正在刷新…')
              ctx.timeout(function () { window.location.reload() }, 500)
            }).catch(function (e) { toast('删除失败：' + String((e && e.message) || e)) })
          }
          children.push(React.createElement('div', {
            key: 'backdrop',
            onClick: function () { setStore({ menu: null }) },
            onContextMenu: function (ev) { ev.preventDefault(); setStore({ menu: null }) },
            style: { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, zIndex: 10000, background: 'transparent' },
          }))
          var items = []
          items.push(React.createElement('div', {
            key: 'label',
            style: { padding: '6px 16px', fontSize: '11px', color: '#9a9ab0', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, m.label || '会话'))
          if (m.ambiguous && !m.sid) {
            items.push(React.createElement('div', {
              key: 'ambig',
              style: { padding: '4px 16px 8px', fontSize: '11px', color: '#f5a97f', maxWidth: '260px' },
            }, '存在多个同名会话，无法确定目标；请重命名后再试。'))
          }
          if (m.confirm) {
            items.push(React.createElement('div', {
              key: 'yes',
              style: { padding: '8px 16px', cursor: 'pointer', color: '#ff7b72', fontSize: '13px', fontWeight: 'bold', whiteSpace: 'nowrap' },
              onMouseEnter: function (e) { e.currentTarget.style.background = '#313244' },
              onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' },
              onClick: doArchive,
            }, '确认删除该会话'))
            items.push(React.createElement('div', {
              key: 'no',
              style: { padding: '8px 16px', cursor: 'pointer', fontSize: '13px', whiteSpace: 'nowrap' },
              onMouseEnter: function (e) { e.currentTarget.style.background = '#313244' },
              onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' },
              onClick: function () { setStore({ menu: null }) },
            }, '取消'))
          } else if (!m.ambiguous || m.sid) {
            items.push(React.createElement('div', {
              key: 'del',
              style: { padding: '8px 16px', cursor: 'pointer', color: '#ff7b72', fontSize: '13px', whiteSpace: 'nowrap' },
              onMouseEnter: function (e) { e.currentTarget.style.background = '#313244' },
              onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' },
              onClick: confirmItem,
            }, '删除该会话…'))
          }
          children.push(React.createElement('div', { key: 'menu', style: {
            position: 'fixed', left: m.x + 'px', top: m.y + 'px', background: '#1e1e2e',
            border: '1px solid #45475a', borderRadius: '8px', padding: '4px 0', minWidth: '150px',
            boxShadow: '0 6px 16px rgba(0,0,0,.4)', zIndex: 10001,
          } }, items))
        }
        return React.createElement('div', null, children)
      }

      ctx.effect(function () {
        function onCtx(e) {
          // Only react to selectable session rows inside the workspace list.
          // dsh-client-ui-workspace marks session rows (and session search
          // results) with role="treeitem" + aria-selected, while workspace/
          // project group rows use role="treeitem" + aria-expanded — the
          // [aria-selected] qualifier excludes those other trees.
          var el = e.target && e.target.closest ? e.target.closest('[role="treeitem"][aria-selected]') : null
          if (!el) return
          var list = el.closest('[data-dsh-role="session-list"], [class*="session"], nav, aside')
          if (!list) return
          var titleEl = el.querySelector('span[class*="title"]')
          var title = (titleEl ? titleEl.textContent : el.textContent) || ''
          title = title.replace(/\s+/g, ' ').trim()
          if (!title) return
          e.preventDefault()
          e.stopPropagation()
          var fiberId = resolveSessionId(el)
          if (fiberId) {
            // Authoritative path: no title lookup at all.
            setStore({ menu: { x: e.clientX, y: e.clientY, sid: fiberId, label: title } })
            return
          }
          listSessionsApi().then(function (all) {
            var matches = []
            for (var i = 0; i < all.length; i++) {
              if (all[i].title === title) matches.push(all[i])
            }
            setStore({
              menu: {
                x: e.clientX, y: e.clientY,
                sid: matches.length === 1 ? matches[0].id : null,
                ambiguous: matches.length > 1,
                label: title,
              },
            })
          }).catch(function () {
            setStore({ menu: { x: e.clientX, y: e.clientY, sid: null, label: title } })
          })
        }
        document.addEventListener('contextmenu', onCtx, true)
        return function () { document.removeEventListener('contextmenu', onCtx, true) }
      })

      ctx.slots.inject('conversation.session.header.actions', function () {
        return ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'input-history', order: 50, label: '输入历史' },
          HistoryHook,
        )
      })
      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register(
          { name: 'shell.overlay', id: 'input-history-overlay', order: 100, label: '输入历史浮层' },
          Overlay,
        )
      })
    }

    var module = { exports: {} }
    var exports = module.exports
    exports.inject = ['slots', 'timer']
    exports.apply = apply
    return module.exports
  },
})