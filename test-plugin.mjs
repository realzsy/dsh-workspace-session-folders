/**
 * Offline contract tests for dsh-workspace-session-folders.
 *
 * Runs the plugin against a fake Cordis context and a scratch sandbox on
 * disk. No DSH runtime is needed; everything here exercises the plugin's
 * observable contract: folder assignment, marker files, topic-title renames,
 * recovery after clear/compact/interrupted renames, and config behavior.
 */

import { mkdirSync, rmSync, statSync, writeFileSync, existsSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const PLUGIN = new URL('./index.js', import.meta.url).href
const ROOT = new URL('./.test-sandbox', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const DATE = '2026-11-21' // createdAt Date.UTC(2026,10,21,2,0,0) -> local calendar on UTC+8

const pass = []
const fail = []
function check(label, condition) {
  if (condition) pass.push(label)
  else fail.push(label)
}

function isDir(p) { try { return statSync(p).isDirectory() } catch { return false } }
function isFile(p) { try { return statSync(p).isFile() } catch { return false } }
function markerOf(folder) {
  try { return JSON.parse(readFileSync(path.join(folder, '.session-folder.json'), 'utf8')) } catch { return undefined }
}

async function until(predicate, ms = 2000, step = 10) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(step)
  }
  return predicate()
}

/** The fake workspace header for one session. Explicit `undefined` option values are honored. */
function makeSession(id, opts = {}) {
  const header = { id, origin: 'agent', cwd: ROOT, createdAt: Date.UTC(2026, 10, 21, 2, 0, 0), ...opts }
  return { id, header }
}

function makePayload(session, source = 'fresh') {
  return { agent: { id: session.id, agent: { id: session.id, origin: session.header.origin }, session }, source, signal: undefined }
}

/** A fake Cordis context wired to per-session working-directory state. */
async function makeHarness({ projection = ROOT, setImpl, ...config } = {}) {
  const state = { projection, perSession: new Map() }
  const calls = []
  const listeners = {}
  const ctx = {
    logger: {
      info: (...a) => calls.push(['info', String(a[0] ?? '')]),
      warn: (...a) => calls.push(['warn', String(a[0] ?? '')]),
    },
    workingDirectory: {
      get: session => (session && state.perSession.has(session.id) ? state.perSession.get(session.id) : state.projection),
      set: async (agent, p) => {
        calls.push(['set', p])
        if (setImpl) return setImpl(agent, p)
        // Per-session only: the default projection stays untouched, matching the
        // real host where each session has its own working directory.
        state.perSession.set(agent.session.id, p)
        return true
      },
    },
    systemPrompt: {
      section: def => {
        state.sectionDef = def
        const text = typeof def.text === 'function' ? def.text({}) : def.text
        calls.push(['section', def.name, def.order, typeof text === 'string' && text.length > 0])
        return () => calls.push(['dispose-section'])
      },
    },
    on: (name, fn) => { listeners[name] = fn; return () => calls.push(['dispose-listener']) },
    effect: fn => { calls.push(['effect']); fn(); return () => calls.push(['dispose-effect']) },
  }
  const mod = await import(PLUGIN)
  const cleanup = mod.apply(ctx, config)
  return { ctx, listeners, state, calls, cleanup }
}

async function fireAgent(h, session, source = 'fresh') {
  await h.listeners['agent/created'](makePayload(session, source))
}

async function fireTitle(h, session, title, source = { kind: 'provider', provider: 'test' }) {
  await h.listeners['session/event'](session, { type: 'session/title', data: { title, messageSeqs: [], source } })
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })

  // ---- 1. fresh assignment: folder, subfolders, README, marker, set() ----
  {
    const h = await makeHarness()
    const session = makeSession('freshcase')
    await fireAgent(h, session, 'fresh')
    const folder = path.resolve(ROOT, `${DATE}-freshcase`)
    check('1.1 fresh: set() called with the dated session folder', h.state.perSession.get('freshcase') === folder)
    check('1.2 fresh: folder + process/ + output/ created', isDir(path.join(folder, 'process')) && isDir(path.join(folder, 'output')))
    check('1.3 fresh: README stub written', isFile(path.join(folder, 'README.md')))
    const marker = markerOf(folder)
    check('1.4 fresh: marker records sessionId + dateSegment', marker?.sessionId === 'freshcase' && marker?.dateSegment === DATE)
    check('1.5 fresh: no recovery log', !h.calls.some(c => c[0] === 'info' && c[1].includes('(recovered)')))
    h.cleanup()
  }

  // ---- 2. resume with intact durable projection: leave it alone ----
  {
    const folder = path.resolve(ROOT, `${DATE}-resumeintact`)
    mkdirSync(path.join(folder, 'process'), { recursive: true })
    writeFileSync(path.join(folder, '.session-folder.json'), JSON.stringify({ sessionId: 'resumeintact', createdAt: 0, dateSegment: DATE }), 'utf8')
    const h = await makeHarness({ projection: folder })
    const session = makeSession('resumeintact')
    await fireAgent(h, session, 'resume')
    check('2.1 resume intact: set() not called', !h.calls.some(c => c[0] === 'set'))
    check('2.2 resume intact: silent', !h.calls.some(c => c[0] === 'warn'))
    h.cleanup()
  }

  // ---- 3. subagent origin: skipped entirely ----
  {
    const h = await makeHarness()
    const session = makeSession('subchild', { origin: 'subagent' })
    await fireAgent(h, session, 'fresh')
    check('3.1 subagent: no folder assigned', !h.calls.some(c => c[0] === 'set') && !isDir(path.resolve(ROOT, `${DATE}-subchild`)))
    h.cleanup()
  }

  // ---- 4. user-diverged projection (existing dir): skipped ----
  {
    mkdirSync(path.resolve(ROOT, 'elsewhere'), { recursive: true })
    const h = await makeHarness({ projection: path.resolve(ROOT, 'elsewhere') })
    const session = makeSession('diverged')
    await fireAgent(h, session, 'fresh')
    check('4.1 user dir: no set(), no takeover', !h.calls.some(c => c[0] === 'set'))
    h.cleanup()
  }

  // ---- 5. set() failure: swallowed with a warn, never thrown ----
  {
    const h = await makeHarness({ setImpl: async () => { throw new Error('boom') } })
    const session = makeSession('setfail')
    await fireAgent(h, session, 'fresh')
    const folder = path.resolve(ROOT, `${DATE}-setfail`)
    check('5.1 set() throw: folder + marker still on disk', isDir(folder) && markerOf(folder)?.sessionId === 'setfail')
    check('5.2 set() throw: warn logged with the error', h.calls.some(c => c[0] === 'warn' && c[1].includes('assignment failed') && c[1].includes('boom')))
    h.cleanup()
  }

  // ---- 6. missing workspace cwd: skipped silently ----
  {
    const h = await makeHarness()
    const session = makeSession('nocwd', { cwd: undefined })
    await fireAgent(h, session, 'fresh')
    check('6.1 no cwd: skipped without a folder', !h.calls.some(c => c[0] === 'set') && !h.calls.some(c => c[0] === 'warn'))
    h.cleanup()
  }

  // ---- 7. cleanup: every listener + section disposed ----
  {
    const h = await makeHarness()
    const disposesBefore = h.calls.filter(c => c[0] === 'dispose-listener').length
    h.cleanup()
    const disposesAfter = h.calls.filter(c => c[0] === 'dispose-listener').length
    check('7.1 cleanup disposes all 3 listeners', disposesAfter - disposesBefore >= 3)
    check('7.2 cleanup disposes the section', h.calls.some(c => c[0] === 'dispose-section'))
  }

  // ---- 8. custom rootName + subfolders, readme off ----
  {
    const h = await makeHarness({ rootName: 'convs', subfolders: ['work', 'final', 'scratch'], readme: false })
    const session = makeSession('zz9plural')
    await fireAgent(h, session, 'fresh')
    const folder = path.resolve(ROOT, 'convs', `${DATE}-zz9plural`)
    check('8.1 nesting: folder under rootName with custom subfolders', h.state.perSession.get('zz9plural') === folder
      && isDir(path.join(folder, 'work')) && isDir(path.join(folder, 'final')) && isDir(path.join(folder, 'scratch')))
    check('8.2 readme:false respected, marker still written', !existsSync(path.join(folder, 'README.md')) && markerOf(folder)?.sessionId === 'zz9plural')
    h.cleanup()
  }

  // ---- 9. enabled:false: fully dormant ----
  {
    const h = await makeHarness({ enabled: false })
    check('9.1 disabled: no listeners, no section, no effect', h.listeners['agent/created'] === undefined
      && h.listeners['session/event'] === undefined && !h.calls.some(c => c[0] === 'section') && !h.calls.some(c => c[0] === 'effect'))
  }

  // ---- 10. promptSection:false: no section, listeners still armed ----
  {
    const h = await makeHarness({ promptSection: false })
    check('10.1 promptSection:false: listeners armed, section + effect absent', h.listeners['agent/created'] !== undefined
      && h.listeners['session/event'] !== undefined && h.listeners['session/disposed'] !== undefined
      && !h.calls.some(c => c[0] === 'section') && !h.calls.some(c => c[0] === 'effect'))
    h.cleanup()
  }

  // ---- 11. the headline feature: rename to "date + conversation topic" ----
  const h1 = await makeHarness()
  {
    const session = makeSession('titlecase1')
    await fireAgent(h1, session, 'fresh')
    const idFolder = path.resolve(ROOT, `${DATE}-titlecase1`)
    writeFileSync(path.join(idFolder, 'process', 'notes.txt'), 'work in flight', 'utf8')
    await fireTitle(h1, session, '墨水屏阅读器定制系统')
    const titled = path.resolve(ROOT, `${DATE}-墨水屏阅读器定制系统`)
    check('11.1 rename: projection re-pointed to topic folder', await until(() => h1.state.perSession.get('titlecase1') === titled))
    check('11.2 rename: old id folder gone', !isDir(idFolder))
    check('11.3 rename: in-flight process files moved along', readFileSync(path.join(titled, 'process', 'notes.txt'), 'utf8') === 'work in flight')
    check('11.4 rename: output/ still present, README moved along', isDir(path.join(titled, 'output')) && isFile(path.join(titled, 'README.md')))
    const marker = markerOf(titled)
    check('11.5 rename: marker keeps owner + records titleName', marker?.sessionId === 'titlecase1' && marker?.title === '墨水屏阅读器定制系统'
      && marker?.titleName === `${DATE}-墨水屏阅读器定制系统`)
    check('11.6 rename: info log', h1.calls.some(c => c[0] === 'info' && c[1].includes('folder renamed')))
  }

  // ---- 12. fallback titles ignored; the later provider title renames ----
  {
    const session = makeSession('fallback1')
    await fireAgent(h1, session, 'fresh')
    await fireTitle(h1, session, '占位回退标题', { kind: 'fallback' })
    await sleep(80)
    const idFolder = path.resolve(ROOT, `${DATE}-fallback1`)
    check('12.1 fallback: no rename happened', h1.state.perSession.get('fallback1') === idFolder && !isDir(path.resolve(ROOT, `${DATE}-占位回退标题`)))
    await fireTitle(h1, session, '真正主题')
    const titled = path.resolve(ROOT, `${DATE}-真正主题`)
    check('12.2 provider title: renames afterwards', await until(() => h1.state.perSession.get('fallback1') === titled))
  }

  // ---- 13. user-set directory (no marker): never renamed ----
  {
    const h = await makeHarness()
    mkdirSync(path.resolve(ROOT, 'userdir'), { recursive: true })
    const session = makeSession('userset')
    await fireAgent(h, session, 'fresh') // normal assignment happens first
    h.state.perSession.set('userset', path.resolve(ROOT, 'userdir')) // then the user redirects
    await fireTitle(h, session, '用户改了目录')
    await sleep(80)
    check('13.1 user dir: no rename, no set() storm', !h.calls.some(c => c[0] === 'set' && c[1].includes('用户改了目录'))
      && isDir(path.resolve(ROOT, 'userdir')) && !isDir(path.resolve(ROOT, `${DATE}-用户改了目录`)))
    h.cleanup()
  }

  // ---- 14. once-only: a second title never moves the folder again ----
  {
    const session = makeSession('titlecase1')
    const before = h1.calls.filter(c => c[0] === 'set').length
    await fireTitle(h1, session, '第二个标题')
    await sleep(80)
    check('14.1 once-only: no second rename, no extra set()', h1.calls.filter(c => c[0] === 'set').length === before
      && h1.state.perSession.get('titlecase1') === path.resolve(ROOT, `${DATE}-墨水屏阅读器定制系统`)
      && !isDir(path.resolve(ROOT, `${DATE}-第二个标题`)))
  }

  // ---- 15. same-date collisions: the second session suffixed -2 ----
  {
    const h = await makeHarness()
    const a = makeSession('collideA')
    const b = makeSession('collideB')
    await fireAgent(h, a, 'fresh')
    await fireAgent(h, b, 'fresh')
    await fireTitle(h, a, '共享主题')
    const first = path.resolve(ROOT, `${DATE}-共享主题`)
    const second = path.resolve(ROOT, `${DATE}-共享主题-2`)
    check('15.1 collision: A keeps the plain topic name', await until(() => h.state.perSession.get('collideA') === first))
    await fireTitle(h, b, '共享主题') // fired after A landed: B must see the collision
    check('15.2 collision: B suffixed to -2', await until(() => h.state.perSession.get('collideB') === second))
    check('15.3 collision: markers record distinct titleNames', markerOf(first)?.titleName === `${DATE}-共享主题`
      && markerOf(second)?.titleName === `${DATE}-共享主题-2`)
    h.cleanup()
  }

  // ---- 16. titleNaming:false: no title listeners, assignment unaffected ----
  {
    const h = await makeHarness({ titleNaming: false })
    const session = makeSession('notitle')
    await fireAgent(h, session, 'fresh')
    check('16.1 titleNaming:false: no session/event or session/disposed listeners', h.listeners['session/event'] === undefined && h.listeners['session/disposed'] === undefined)
    check('16.2 titleNaming:false: assignment still works', h.state.perSession.get('notitle') === path.resolve(ROOT, `${DATE}-notitle`))
    h.cleanup()
  }

  // ---- 17. clear/compact recovery: the marker finds the TITLED folder ----
  {
    const session = makeSession('titlecase1')
    h1.state.perSession.set('titlecase1', ROOT) // durable projection folded back to the workspace
    await fireAgent(h1, session, 'clear')
    const titled = path.resolve(ROOT, `${DATE}-墨水屏阅读器定制系统`)
    check('17.1 clear: recovered the topic-named folder', await until(() => h1.state.perSession.get('titlecase1') === titled))
    check('17.2 clear: recovery logged', h1.calls.some(c => c[0] === 'info' && c[1].includes('(recovered)')))
    check('17.3 clear: id-folder never recreated', !isDir(path.resolve(ROOT, `${DATE}-titlecase1`)))
  }

  // ---- 18. resume after a crash mid-rename: marker recovers the target ----
  {
    const h = await makeHarness()
    const session = makeSession('crash1')
    await fireAgent(h, session, 'fresh')
    const idFolder = path.resolve(ROOT, `${DATE}-crash1`)
    const titled = path.resolve(ROOT, `${DATE}-崩溃恢复主题`)
    renameSync(idFolder, titled) // crash window: renamed + marker updated, set() never landed
    writeFileSync(path.join(titled, '.session-folder.json'), JSON.stringify({
      sessionId: 'crash1', createdAt: session.header.createdAt, dateSegment: DATE,
      title: '崩溃恢复主题', titleName: `${DATE}-崩溃恢复主题`, renamedAt: 1,
    }), 'utf8')
    h.state.perSession.set('crash1', idFolder) // durable projection still points at the now-missing old path
    await fireAgent(h, session, 'resume')
    check('18.1 crash resume: recovered the titled folder, not a duplicate', await until(() => h.state.perSession.get('crash1') === titled)
      && !isDir(idFolder))
    check('18.2 crash resume: subfolders re-ensured in the recovered folder', isDir(path.join(titled, 'process')) && isDir(path.join(titled, 'output')))
    check('18.3 crash resume: recovery logged', h.calls.some(c => c[0] === 'info' && c[1].includes('(recovered)')))
    h.cleanup()
  }

  // ---- 19. stale missing projection on startup: deterministic self-heal ----
  {
    const h = await makeHarness({ projection: path.resolve(ROOT, 'does-not-exist') })
    const session = makeSession('stalecase')
    await fireAgent(h, session, 'startup')
    check('19.1 stale projection: fresh deterministic folder assigned', h.state.perSession.get('stalecase') === path.resolve(ROOT, `${DATE}-stalecase`))
    h.cleanup()
  }

  // ---- 20. unsafe title characters sanitized ----
  {
    const h = await makeHarness()
    const session = makeSession('unsafecase')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '  带非法/字符:的*主题?  ')
    const expected = path.resolve(ROOT, `${DATE}-带非法 字符 的 主题`)
    check('20.1 unsafe chars: sanitized into a safe folder name', await until(() => h.state.perSession.get('unsafecase') === expected))
    h.cleanup()
  }

  // ---- 21. maxTitleLength truncation in code points ----
  {
    const h = await makeHarness({ maxTitleLength: 5 })
    const session = makeSession('truncase')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '这是一个很长很长很长很长的会话主题')
    check('21.1 maxTitleLength: truncated to the configured cap', await until(() => h.state.perSession.get('truncase') === path.resolve(ROOT, `${DATE}-这是一个很`)))
    h.cleanup()
  }

  // ---- 22. name taken by a stray FILE: suffixed past it, file intact ----
  {
    const occupied = path.resolve(ROOT, `${DATE}-同名文件`)
    writeFileSync(occupied, 'keep me', 'utf8')
    const h = await makeHarness()
    const session = makeSession('suffixfile')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '同名文件')
    const expected = path.resolve(ROOT, `${DATE}-同名文件-2`)
    check('22.1 occupied by file: suffixed to -2', await until(() => h.state.perSession.get('suffixfile') === expected))
    check('22.2 occupied by file: the stray file untouched', readFileSync(occupied, 'utf8') === 'keep me')
    h.cleanup()
  }

  // ---- 23. set() failure during rename: warn, folder still moved ----
  {
    let setCount = 0
    const h = await makeHarness({
      setImpl: async (agent, p) => {
        setCount += 1
        if (setCount > 1) throw new Error('setfail-later')
        h.state.perSession.set(agent.session.id, p)
        h.state.projection = p
        return true
      },
    })
    const session = makeSession('latersetfail')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '重定向失败')
    const titled = path.resolve(ROOT, `${DATE}-重定向失败`)
    await until(() => isDir(titled), 2000)
    await sleep(80)
    check('23.1 set() throws post-rename: folder still renamed on disk', isDir(titled) && !isDir(path.resolve(ROOT, `${DATE}-latersetfail`)))
    check('23.2 set() throws post-rename: warn carries the error, no crash', h.calls.some(c => c[0] === 'warn' && c[1].includes('setfail-later')))
    h.cleanup()
  }

  // ---- 24. session/disposed: map cleanup makes later titles no-op ----
  {
    const session = makeSession('disposed1')
    await fireAgent(h1, session, 'fresh')
    const before = h1.calls.filter(c => c[0] === 'set').length
    await h1.listeners['session/disposed']({ id: 'disposed1' })
    await fireTitle(h1, session, '已释放会话')
    await sleep(80)
    check('24.1 disposed: later titles no-op', h1.calls.filter(c => c[0] === 'set').length === before
      && !isDir(path.resolve(ROOT, `${DATE}-已释放会话`)))
    h1.cleanup() // h1 retired here: it served cases 11, 12, 14, 17, and 24
  }

  // ---- 25. title event before assignment landed: workspace never touched ----
  {
    const h = await makeHarness()
    const session = makeSession('pretitle')
    await fireAgent(h, session, 'fresh')
    h.state.perSession.set('pretitle', ROOT) // simulate: projection still the workspace root
    const before = h.calls.filter(c => c[0] === 'set').length
    await fireTitle(h, session, '还没落位')
    await sleep(80)
    check('25.1 pre-assign title: workspace root never renamed', !isDir(path.resolve(ROOT, `${DATE}-还没落位`))
      && h.calls.filter(c => c[0] === 'set').length === before)
    h.cleanup()
  }

  // ---- 26. workspaces allowlist: listed workspace assigned, section scoped ----
  {
    const h = await makeHarness({ workspaces: [ROOT] })
    const session = makeSession('allowcase')
    await fireAgent(h, session, 'fresh')
    const folder = path.resolve(ROOT, `${DATE}-allowcase`)
    check('26.1 allowlist match: folder assigned', h.state.perSession.get('allowcase') === folder && isDir(folder))
    const textFn = h.state.sectionDef?.text
    check('26.2 allowlist: section text is a per-session function', typeof textFn === 'function')
    if (typeof textFn === 'function') {
      check('26.3 allowlist: section shown inside listed workspace', textFn({ session }).includes('private working subfolder'))
      check('26.4 allowlist: section suppressed outside listed workspaces', textFn({ session: makeSession('outside26', { cwd: path.resolve(ROOT, '..', 'elsewhere26') }) }) === '')
    }
    h.cleanup()
  }

  // ---- 27. workspaces allowlist: unlisted workspace skipped silently ----
  {
    const h = await makeHarness({ workspaces: [path.resolve(ROOT, '..', 'listed-only-27')] })
    const session = makeSession('denycase')
    await fireAgent(h, session, 'fresh')
    check('27.1 allowlist miss: no set(), no folder, no warn', !h.calls.some(c => c[0] === 'set')
      && !isDir(path.resolve(ROOT, `${DATE}-denycase`)) && !h.calls.some(c => c[0] === 'warn'))
    await fireTitle(h, session, '不应重命名27')
    await sleep(80)
    check('27.2 allowlist miss: title event also a no-op', !isDir(path.resolve(ROOT, `${DATE}-不应重命名27`))
      && !h.calls.some(c => c[0] === 'set'))
    h.cleanup()
  }

  // ---- 28. allowlist: workspace nested under a listed path matches ----
  {
    const subws = path.resolve(ROOT, 'subws28')
    mkdirSync(subws, { recursive: true })
    const h = await makeHarness({ projection: subws, workspaces: [ROOT] })
    const session = makeSession('nested28', { cwd: subws })
    await fireAgent(h, session, 'fresh')
    check('28.1 allowlist nested: folder assigned under the nested workspace', h.state.perSession.get('nested28') === path.resolve(subws, `${DATE}-nested28`))
    h.cleanup()
  }

  // ---- 29. allowlist: trailing separator / Windows case-insensitive entry ----
  if (process.platform === 'win32') {
    const h = await makeHarness({ workspaces: [ROOT.toUpperCase() + path.sep] })
    const session = makeSession('allowwin29')
    await fireAgent(h, session, 'fresh')
    check('29.1 win32 entry (upper-case + trailing sep): folder assigned', h.state.perSession.get('allowwin29') === path.resolve(ROOT, `${DATE}-allowwin29`))
    h.cleanup()
  }

  // ---- 30. allowlist with no usable absolute path: fail closed + warn ----
  {
    const h = await makeHarness({ workspaces: ['relative/path', '', 42] })
    check('30.1 unusable entries: startup warn', h.calls.some(c => c[0] === 'warn' && c[1].includes('no usable absolute path')))
    const session = makeSession('failclosed30')
    await fireAgent(h, session, 'fresh')
    check('30.2 unusable entries: nothing assigned', !h.calls.some(c => c[0] === 'set') && !isDir(path.resolve(ROOT, `${DATE}-failclosed30`)))
    h.cleanup()
  }

  // ---- 31. empty workspaces list: unrestricted (previous default) ----
  {
    const h = await makeHarness({ workspaces: [] })
    const session = makeSession('opencase31')
    await fireAgent(h, session, 'fresh')
    check('31.1 workspaces:[]: folder assigned, no fail-closed warn', h.state.perSession.get('opencase31') === path.resolve(ROOT, `${DATE}-opencase31`)
      && !h.calls.some(c => c[0] === 'warn' && c[1].includes('no usable absolute path')))
    h.cleanup()
  }

  // ---- 32. single-string workspaces entry ----
  {
    const h = await makeHarness({ workspaces: ROOT })
    const session = makeSession('singlest32')
    await fireAgent(h, session, 'fresh')
    check('32.1 workspaces as one string: folder assigned', h.state.perSession.get('singlest32') === path.resolve(ROOT, `${DATE}-singlest32`))
    h.cleanup()
  }

  // ---- 33. narrowed allowlist: existing folder never renamed ----
  {
    const folder = path.resolve(ROOT, `${DATE}-narrow33`)
    mkdirSync(path.join(folder, 'process'), { recursive: true })
    writeFileSync(path.join(folder, '.session-folder.json'), JSON.stringify({ sessionId: 'narrow33', createdAt: 0, dateSegment: DATE }), 'utf8')
    const h = await makeHarness({ projection: folder, workspaces: [path.resolve(ROOT, '..', 'listed-only-33')] })
    const session = makeSession('narrow33')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '不应重命名33')
    await sleep(80)
    check('33.1 narrowed allowlist: folder untouched, no rename', isDir(folder)
      && !isDir(path.resolve(ROOT, `${DATE}-不应重命名33`)) && !h.calls.some(c => c[0] === 'set'))
    h.cleanup()
  }

  // ---- 34. excludeWorkspaces: exact exclusion, no allowlist ----
  {
    const h = await makeHarness({ excludeWorkspaces: [ROOT] })
    const session = makeSession('excluded34')
    await fireAgent(h, session, 'fresh')
    check('34.1 excluded workspace: no set(), no folder, no warn', !h.calls.some(c => c[0] === 'set')
      && !isDir(path.resolve(ROOT, `${DATE}-excluded34`)) && !h.calls.some(c => c[0] === 'warn'))
    await fireTitle(h, session, '不应重命名34')
    await sleep(80)
    check('34.2 excluded workspace: title event also a no-op', !isDir(path.resolve(ROOT, `${DATE}-不应重命名34`))
      && !h.calls.some(c => c[0] === 'set'))
    const textFn = h.state.sectionDef?.text
    check('34.3 excluded workspace: prompt section suppressed there', typeof textFn === 'function' && textFn({ session }) === '')
    h.cleanup()
  }

  // ---- 35. excludeWorkspaces wins over the allowlist ----
  {
    const h = await makeHarness({ workspaces: [ROOT], excludeWorkspaces: [ROOT] })
    const session = makeSession('excludewins35')
    await fireAgent(h, session, 'fresh')
    check('35.1 allowlisted but excluded: no folder assigned', !h.calls.some(c => c[0] === 'set')
      && !isDir(path.resolve(ROOT, `${DATE}-excludewins35`)))
    h.cleanup()
  }

  // ---- 36. excludeWorkspaces: nested workspace excluded, sibling unaffected ----
  {
    const excl = path.resolve(ROOT, 'excl36')
    const subws = path.resolve(excl, 'subws36')
    const other = path.resolve(ROOT, 'other36')
    mkdirSync(subws, { recursive: true })
    mkdirSync(other, { recursive: true })
    const h = await makeHarness({ projection: subws, excludeWorkspaces: [excl] })
    const nested = makeSession('nestedex36', { cwd: subws })
    await fireAgent(h, nested, 'fresh')
    check('36.1 nested under excluded path: no folder assigned', !h.calls.some(c => c[0] === 'set')
      && !isDir(path.resolve(subws, `${DATE}-nestedex36`)))
    h.state.projection = other
    const sibling = makeSession('sibling36', { cwd: other })
    await fireAgent(h, sibling, 'fresh')
    check('36.2 workspace outside the excluded path: still assigned', h.state.perSession.get('sibling36') === path.resolve(other, `${DATE}-sibling36`))
    h.cleanup()
    const h2 = await makeHarness({ excludeWorkspaces: ['relative/only'] })
    check('36.3 unusable exclude entries: startup warn', h2.calls.some(c => c[0] === 'warn' && c[1].includes('nothing will be excluded')))
    h2.cleanup()
  }

  // ---- summary ----
  console.log(`\n${pass.length} passed, ${fail.length} failed`)
  if (fail.length > 0) {
    console.log('FAILED:')
    for (const f of fail) console.log(`  - ${f}`)
    process.exitCode = 1
  }
}

await main()
