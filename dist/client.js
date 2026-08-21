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
      return fetch(path, init).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.json()
      })
    }
    function historyOf(sessionId) {
      return api('/api/dsh-session-plugin/history?sessionId=' + encodeURIComponent(sessionId))
        .then(function (d) { return Array.isArray(d.history) ? d.history : [] })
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
        setStore({ toast: { msg: msg } })
        ctx.timeout(function () { if (store.toast) setStore({ toast: null }) }, 3000)
      }

      function HistoryHook(props) {
        var historyRef = React.useRef([])
        var recallRef = React.useRef(null)
        var actionsRef = React.useRef(null)
        actionsRef.current = props.inputActions

        React.useEffect(function () {
          var cancelled = false
          recallRef.current = null
          historyRef.current = []
          var sid = props.sessionId
          if (!sid) return function () { cancelled = true }
          historyOf(sid).then(function (list) {
            if (!cancelled) historyRef.current = list
          }).catch(function () {
            if (!cancelled) historyRef.current = []
          })
          return function () { cancelled = true }
        }, [props.sessionId])

        var draft = props.useInput
          ? props.useInput(function (s) { return (s && s.draft) || '' })
          : ''
        var draftRef = React.useRef('')
        draftRef.current = draft
        React.useEffect(function () {
          if (draft === '') recallRef.current = null
        }, [draft])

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
          actions.setDraft(cur === null ? '' : hist[cur])
          return true
        }

        React.useEffect(function () {
          function onKey(e) {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
            var active = document.activeElement
            if (!active) return
            if (active.tagName !== 'TEXTAREA' || !active.hasAttribute('data-phase')) return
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
          children.push(React.createElement('div', {
            key: 'backdrop',
            onClick: function () { setStore({ menu: null }) },
            style: { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, zIndex: 10000, background: 'transparent' },
          }))
          children.push(React.createElement('div', { key: 'menu', style: {
            position: 'fixed', left: m.x + 'px', top: m.y + 'px', background: '#1e1e2e',
            border: '1px solid #45475a', borderRadius: '8px', padding: '4px 0', minWidth: '150px',
            boxShadow: '0 6px 16px rgba(0,0,0,.4)', zIndex: 10001,
          } },
            React.createElement('div', {
              style: { padding: '6px 16px', fontSize: '11px', color: '#9a9ab0', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, m.label || '会话'),
            React.createElement('div', {
              style: { padding: '8px 16px', cursor: 'pointer', color: '#ff7b72', fontSize: '13px', whiteSpace: 'nowrap' },
              onMouseEnter: function (e) { e.currentTarget.style.background = '#313244' },
              onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' },
              onClick: function () {
                var sid = m.sid
                setStore({ menu: null })
                if (!sid) { toast('无法定位该会话'); return }
                toast('正在删除该会话…')
                archiveApi(sid).then(function () {
                  toast('已删除，正在刷新…')
                  ctx.timeout(function () { window.location.reload() }, 500)
                }).catch(function (e) { toast('删除失败：' + String((e && e.message) || e)) })
              },
            }, '删除该会话')
          ))
        }
        return React.createElement('div', null, children)
      }

      ctx.effect(function () {
        function onCtx(e) {
          var el = e.target && e.target.closest ? e.target.closest('[role="treeitem"]') : null
          if (!el) return
          var titleEl = el.querySelector('span[class*="title"]')
          var title = (titleEl ? titleEl.textContent : el.textContent) || ''
          title = title.replace(/\s+/g, ' ').trim()
          if (!title) return
          e.preventDefault()
          e.stopPropagation()
          listSessionsApi().then(function (list) {
            var match = null
            for (var i = 0; i < list.length; i++) {
              if (list[i].title === title) { match = list[i]; break }
            }
            setStore({ menu: { x: e.clientX, y: e.clientY, sid: match ? match.id : null, label: title } })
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