import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')

// Behavior doubles for the bundle's hooks and DOM reads. These deliberately do
// not render a UI or claim to verify Chromium/Lexical's actual line geometry.
function createHarness({ kind = 'lexical', draft = '', history = ['older', 'first\nsecond\nthird'], phase, wrap = 'off', services = {}, deleted = [] } = {}) {
  const listeners = new Map()
  const hooks = []
  const effects = []
  const cleanups = []
  const writes = []
  const timers = new Map()
  const requests = []
  let timerId = 0
  let cursor = 0
  let dirty = false
  let tree
  let Hook
  let Overlay
  let plugin
  let text = draft
  let caretLine = 0
  let visualLines = 1
  let selection
  let geometry = true
  const textNode = { nodeType: 3 }
  const surface = {
    tagName: kind === 'textarea' ? 'TEXTAREA' : 'DIV',
    wrap,
    value: draft,
    textContent: draft,
    hasAttribute: key => key === 'data-phase' || (kind === 'lexical' && key === 'data-composer-input'),
    getAttribute: key => key === 'role' ? 'textbox' : null,
    contains: node => node === surface || node === textNode,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end },
    focus() { document.activeElement = surface },
  }
  function rect(line, width = 100) { return { top: line * 20, bottom: line * 20 + 16, height: 16, width } }
  const document = {
    activeElement: surface,
    querySelector: () => surface,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    getSelection: () => selection,
    createRange: () => ({
      selectNodeContents() {},
      getClientRects: () => geometry ? Array.from({ length: visualLines }, (_, i) => rect(i)) : [],
    }),
  }
  surface.ownerDocument = document
  function setCaret(position, { end = position, line, lines, outside = false, measurable = true } = {}) {
    surface.selectionStart = position
    surface.selectionEnd = end
    visualLines = lines ?? text.split('\n').length
    caretLine = line ?? text.slice(0, position).split('\n').length - 1
    geometry = measurable
    const node = outside ? {} : textNode
    const range = {
      startContainer: node, endContainer: node, startOffset: position, endOffset: end,
      collapsed: position === end,
      getClientRects: () => geometry ? [rect(caretLine, 0)] : [],
    }
    selection = {
      rangeCount: 1, isCollapsed: position === end,
      anchorNode: node, focusNode: node,
      getRangeAt: () => range,
    }
  }
  setCaret(text.length)
  const React = {
    useRef(initial) {
      const index = cursor++
      return hooks[index] ||= { current: initial }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], value => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value; dirty = true }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (!previous || !deps || deps.some((value, i) => value !== previous.deps[i])) {
        hooks[index] = { deps }
        effects.push(() => {
          if (previous?.cleanup) previous.cleanup()
          hooks[index].cleanup = fn()
        })
      }
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  }
  const window = {
    innerWidth: 900,
    addEventListener() {}, removeEventListener() {},
    __ModuleLoader__: { load: spec => { plugin = spec.factory(name => { assert.equal(name, 'react'); return React }) } },
    getSelection: () => selection,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId },
    clearTimeout(id) { timers.delete(id) },
  }
  vm.runInNewContext(source, {
    window, document, console,
    fetch: async path => {
      requests.push(path)
      return { ok: true, json: async () => path.endsWith('/deleted') ? { ids: deleted } : { history, limit: 100 } }
    },
  }, { filename: 'dsh-session-plugin/client.js' })
  plugin.apply({
    get: name => services[name],
    effect(fn) { cleanups.push(fn()) }, timeout() {},
    slots: {
      inject(name, fn) { fn() },
      register(meta, component) {
        if (meta.id === 'input-history') Hook = component
        if (meta.id === 'input-history-overlay') Overlay = component
        return () => {}
      },
    },
  })
  const props = {
    sessionId: 'test-session',
    useInput: selector => selector({ draft: text, phase }),
    inputActions: { setDraft(value) {
      writes.push(value)
      if (text === value) return
      text = value
      surface.value = value
      surface.textContent = value
      setCaret(value.length)
      dirty = true
    } },
  }
  function render() {
    cursor = 0
    dirty = false
    tree = Hook(props)
    while (effects.length) effects.shift()()
  }
  async function settle() {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
      if (dirty) render()
    }
  }
  render()
  return {
    surface, document, writes, setCaret, settle, requests,
    async updateInput(nextDraft, nextPhase = phase, sessionId = props.sessionId) {
      text = nextDraft
      phase = nextPhase
      props.sessionId = sessionId
      surface.value = text
      surface.textContent = text
      setCaret(text.length)
      render()
      await settle()
    },
    async runTimers(delay) {
      for (const [id, timer] of [...timers]) {
        if (timer.delay === delay) { timers.delete(id); timer.fn() }
      }
      await settle()
    },
    get draft() { return text },
    get recallLabel() { return tree.children.find(child => child.props.key === 'recall').children[0] },
    get selection() { return selection },
    async key(key, extra = {}) {
      const event = { key, prevented: false, stopped: false,
        preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true }, ...extra }
      for (const listener of listeners.get('keydown')) listener(event)
      await settle()
      return event
    },
    async recallButton() { tree.children.find(child => child.props.key === 'recall').props.onClick(); await settle() },
    get listButton() { return tree.children.find(child => child.props.key === 'list') },
    get header() { return tree },
    async pointerDown(target) {
      for (const listener of listeners.get('pointerdown') || []) listener({ target })
      await settle()
    },
    readOverlay() {
      // Read the registered overlay's output. A separate hook index range
      // keeps the two slot components' state independent in this test double.
      cursor = 1000
      const overlay = Overlay()
      while (effects.length) effects.shift()()
      return overlay
    },
    dispose() {
      for (const hook of hooks) if (hook?.cleanup) hook.cleanup()
      for (const cleanup of cleanups) if (cleanup) cleanup()
    },
  }
}

test('deleted sessions stay out of catalog baselines and removal events sync other tabs', async t => {
  const ids = ['deleted-row', 'keep-row', 'other-tab-row']
  const baseline = { ids, byId: Object.fromEntries(ids.map(id => [id, { id }])) }
  let snapshot = baseline
  let onRemoved
  const listeners = new Set()
  const list = {
    getSnapshot: () => snapshot,
    set(value) { snapshot = value; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const deleted = ['deleted-row']
  const services = {
    sessions: { list },
    remote: { $on(event, callback) { assert.equal(event, 'api-session/removed'); onRemoved = callback } },
  }
  const h = createHarness({ services, deleted })
  t.after(h.dispose)
  await h.settle()
  assert.deepEqual([...snapshot.ids], ['keep-row', 'other-tab-row'])
  list.set(baseline)
  assert.equal(snapshot.byId['deleted-row'], undefined)
  assert.deepEqual([...snapshot.ids], ['keep-row', 'other-tab-row'])
  deleted.push('other-tab-row')
  await onRemoved('other-tab-row')
  assert.deepEqual([...snapshot.ids], ['keep-row'])
  assert.equal(snapshot.byId['other-tab-row'], undefined)
})

test('a rejected send with a retained draft is recalled after clearing and switching sessions', async t => {
  const h = createHarness({ phase: 'plain', history: ['older'] })
  t.after(h.dispose)
  await h.settle()
  await h.updateInput('failed request', 'sending')
  assert.equal(h.recallLabel, '↑ 历史 1')
  await h.updateInput('failed request', 'plain')
  assert.equal(h.recallLabel, '↑ 历史 2')
  await h.updateInput('', 'plain')
  await h.runTimers(250)
  await h.runTimers(2100)
  await h.updateInput('', 'plain', 'different-session')
  assert.equal(h.recallLabel, '↑ 历史 1')
  await h.updateInput('', 'plain', 'test-session')
  assert.equal((await h.key('ArrowUp')).prevented, true)
  assert.equal(h.draft, 'failed request')
})

test('typing and manual clearing do not produce history on modern or legacy hosts', async t => {
  for (const phase of ['plain', undefined]) {
    const h = createHarness({ phase, history: ['older'] })
    t.after(h.dispose)
    await h.settle()
    await h.updateInput('unsent draft')
    await h.updateInput('')
    assert.equal(h.recallLabel, '↑ 历史 1')
    await h.runTimers(250)
    assert.equal(h.recallLabel, '↑ 历史 1')
    assert.equal((await h.key('ArrowUp')).prevented, true)
    assert.equal(h.draft, 'older')
    assert.equal((await h.key('ArrowDown')).prevented, true)
    await h.runTimers(250)
    assert.equal(h.requests.filter(path => path.includes('refresh=1')).length, 1)
  }
})

test('successful sends refresh durable history on modern and legacy hosts while the next draft is typed', async t => {
  for (const phase of ['plain', undefined]) {
    const history = ['older']
    const h = createHarness({ phase, history })
    t.after(h.dispose)
    await h.settle()
    await h.updateInput('sent', phase === 'plain' ? 'sending' : undefined)
    await h.updateInput('', phase)
    await h.updateInput('next draft', phase)
    await h.runTimers(250)
    assert.equal(h.recallLabel, '↑ 历史 1')
    history.push('sent')
    await h.runTimers(2100)
    assert.equal(h.recallLabel, '↑ 历史 2')
    await h.recallButton()
    assert.equal(h.draft, 'sent')
  }
})

test('subsequent durable sends appear ahead of a failed attempt', async t => {
  const history = ['older']
  const h = createHarness({ phase: 'plain', history })
  t.after(h.dispose)
  await h.settle()
  await h.updateInput('failed', 'sending')
  await h.updateInput('failed', 'plain')
  await h.updateInput('later success', 'sending')
  await h.updateInput('', 'plain')
  history.push('later success')
  await h.runTimers(250)
  await h.recallButton()
  assert.equal(h.draft, 'later success')
  await h.recallButton()
  assert.equal(h.draft, 'failed')
})

test('history dropdown renders in the shell overlay and supports search and recall', async t => {
  const h = createHarness()
  t.after(h.dispose)
  await h.settle()
  let focused = false
  const anchor = {
    getBoundingClientRect: () => ({ right: 180, bottom: 40 }),
    contains: target => target === anchor,
    focus() { focused = true },
  }
  h.listButton.props.onClick({ currentTarget: anchor })
  await h.settle()
  assert.equal(h.listButton.props['aria-expanded'], true)
  assert.equal(h.header.children.length, 2)
  const panel = () => h.readOverlay().children.find(child => child.props.key === 'panel')
  assert.equal(panel().props.style.position, 'fixed')
  assert.equal(panel().props.style.left, 8)
  assert.equal(panel().props.style.top, 44)
  panel().children[0].props.onChange({ target: { value: 'older' } })
  await h.settle()
  const rows = panel().children[1].children
  assert.equal(rows.length, 1)
  assert.equal(rows[0].props.title, 'older')
  rows[0].props.onClick()
  await h.settle()
  assert.equal(h.draft, 'older')
  await h.key('Escape')
  assert.equal(panel(), undefined)
  assert.equal(h.listButton.props['aria-expanded'], false)
  assert.equal(focused, true)
  h.listButton.props.onClick({ currentTarget: anchor })
  await h.settle()
  assert.equal(panel().children[0].props.value, '')
  await h.pointerDown(anchor)
  assert.ok(panel())
  await h.pointerDown({})
  assert.equal(panel(), undefined)
  h.listButton.props.onClick({ currentTarget: anchor })
  await h.settle()
  h.dispose()
  assert.equal(panel(), undefined)
})

for (const kind of ['textarea', 'lexical']) {
  test(`${kind}: after recalling multiline history, middle-line arrows edit instead of recalling`, async t => {
    const h = createHarness({ kind })
    t.after(h.dispose)
    await h.settle()
    assert.equal((await h.key('ArrowUp')).prevented, true)
    assert.equal(h.draft, 'first\nsecond\nthird')
    h.setCaret(9)
    assert.equal((await h.key('ArrowUp')).prevented, false)
    assert.equal((await h.key('ArrowDown')).prevented, false)
    assert.deepEqual(h.writes, ['first\nsecond\nthird'])
    h.setCaret(2)
    assert.equal((await h.key('ArrowUp')).prevented, true)
    assert.equal(h.draft, 'older')
  })

  test(`${kind}: first-line recall stashes a multiline draft and last-line Down restores it`, async t => {
    const h = createHarness({ kind, draft: 'my\ndraft' })
    t.after(h.dispose)
    await h.settle()
    assert.equal((await h.key('ArrowUp')).prevented, false)
    h.setCaret(1)
    assert.equal((await h.key('ArrowUp')).prevented, true)
    h.setCaret(h.draft.length)
    assert.equal((await h.key('ArrowDown')).prevented, true)
    assert.equal(h.draft, 'my\ndraft')
    assert.equal((await h.key('ArrowDown')).prevented, false)
  })

  test(`${kind}: selections, IME and modified arrows keep editor control`, async t => {
    const h = createHarness({ kind, draft: 'draft' })
    t.after(h.dispose)
    await h.settle()
    h.setCaret(0, { end: 3 })
    assert.equal((await h.key('ArrowUp')).prevented, false)
    h.setCaret(0)
    for (const extra of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      const event = await h.key('ArrowUp', extra)
      assert.equal(event.prevented, false, JSON.stringify(extra))
      assert.equal(event.stopped, false)
    }
    assert.deepEqual(h.writes, [])
  })

  test(`${kind}: header recall button works from the middle of the draft`, async t => {
    const h = createHarness({ kind, draft: 'my\ndraft' })
    t.after(h.dispose)
    await h.settle()
    h.setCaret(4)
    await h.recallButton()
    assert.equal(h.draft, 'first\nsecond\nthird')
    h.setCaret(h.draft.length)
    await h.key('ArrowDown')
    assert.equal(h.draft, 'my\ndraft')
  })
}

test('restoring an identical draft clears the history position indicator', async t => {
  const h = createHarness({ draft: 'same', history: ['older', 'same'] })
  t.after(h.dispose)
  await h.settle()
  await h.recallButton()
  assert.equal(h.recallLabel, '↑ 历史 2/2')
  assert.equal((await h.key('ArrowDown')).prevented, true)
  assert.equal(h.draft, 'same')
  assert.equal(h.recallLabel, '↑ 历史 2')
})

test('Lexical: soft-wrapped visual lines take priority over history', async t => {
  const h = createHarness({ draft: 'a long soft wrapped message', history: ['older'] })
  t.after(h.dispose)
  await h.settle()
  h.setCaret(15, { line: 1, lines: 3 })
  assert.equal((await h.key('ArrowUp')).prevented, false)
  h.setCaret(2, { line: 0, lines: 3 })
  assert.equal((await h.key('ArrowUp')).prevented, true)
  h.setCaret(1, { line: 0, lines: 2 })
  assert.equal((await h.key('ArrowDown')).prevented, false)
  h.setCaret(4, { line: 1, lines: 2 })
  assert.equal((await h.key('ArrowDown')).prevented, true)
})

test('Lexical: missing, foreign or unmeasurable selection is not intercepted', async t => {
  const h = createHarness({ draft: 'draft' })
  t.after(h.dispose)
  await h.settle()
  h.setCaret(0, { outside: true })
  assert.equal((await h.key('ArrowUp')).prevented, false)
  h.setCaret(0, { measurable: false })
  assert.equal((await h.key('ArrowUp')).prevented, false)
  h.setCaret(0)
  h.selection.rangeCount = 0
  assert.equal((await h.key('ArrowUp')).prevented, false)
  assert.deepEqual(h.writes, [])
})

test('textarea: wrapped input requires an absolute edge when visual geometry is unavailable', async t => {
  const h = createHarness({ kind: 'textarea', wrap: 'soft', draft: 'a long soft wrapped message' })
  t.after(h.dispose)
  await h.settle()
  h.setCaret(15)
  assert.equal((await h.key('ArrowUp')).prevented, false)
  h.setCaret(0)
  assert.equal((await h.key('ArrowUp')).prevented, true)
  h.setCaret(9)
  assert.equal((await h.key('ArrowDown')).prevented, false)
  h.setCaret(h.draft.length)
  assert.equal((await h.key('ArrowDown')).prevented, true)
})
