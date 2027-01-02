/**
 * Offline contract tests for dsh-workspace-session-folders.
 *
 * Runs the plugin against a fake Cordis context and a scratch sandbox on
 * disk. No DSH runtime is needed; everything here exercises the plugin's
 * observable contract: folder assignment, marker files, topic-title renames,
 * recovery after clear/compact/interrupted renames, and config behavior.
 */

import { mkdirSync, rmSync, statSync, writeFileSync, existsSync, readFileSync, renameSync, symlinkSync } from 'node:fs'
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
async function makeHarness({ projection = ROOT, setImpl, titleSnapshot, ...config } = {}) {
  const state = { projection, perSession: new Map() }
  const calls = []
  const listeners = {}
  const sections = []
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
        sections.push(def)
        calls.push(['section', def.name, def.order, typeof def.text === 'function' || (typeof def.text === 'string' && def.text.length > 0)])
        return () => calls.push(['dispose-section'])
      },
    },
    sessionTitle: {
      get: session => (typeof titleSnapshot === 'function' ? titleSnapshot(session) : titleSnapshot),
    },
    on: (name, fn) => { listeners[name] = fn; return () => calls.push(['dispose-listener']) },
    effect: fn => { calls.push(['effect']); fn(); return () => calls.push(['dispose-effect']) },
  }
  const mod = await import(PLUGIN)
  const cleanup = mod.apply(ctx, config)
  const section = sections[0]
  const sectionText = session => {
    if (section === undefined) return undefined
    return typeof section.text === 'function' ? section.text({ session }) : section.text
  }
  return { ctx, listeners, state, calls, cleanup, section, sectionText }
}

/** Run an async block with a simulated process.platform, restoring it afterwards. */
async function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...original, value: platform })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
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

  // ---- 12. fallback names provisionally; the later semantic title upgrades ----
  {
    const session = makeSession('fallback1')
    await fireAgent(h1, session, 'fresh')
    await fireTitle(h1, session, '占位回退标题', { kind: 'fallback' })
    const provisional = path.resolve(ROOT, `${DATE}-占位回退标题`)
    check('12.1 fallback: folder named from the fallback title already', await until(() => h1.state.perSession.get('fallback1') === provisional)
      && !isDir(path.resolve(ROOT, `${DATE}-fallback1`)))
    const provisionalMarker = markerOf(provisional)
    check('12.1b fallback: marker records the provisional source', provisionalMarker?.titleName === `${DATE}-占位回退标题`
      && provisionalMarker?.titleSource === 'fallback' && provisionalMarker?.title === '占位回退标题')
    await fireTitle(h1, session, '真正主题')
    const titled = path.resolve(ROOT, `${DATE}-真正主题`)
    check('12.2 provider title: upgrades the provisional name afterwards', await until(() => h1.state.perSession.get('fallback1') === titled)
      && !isDir(provisional))
    const finalMarker = markerOf(titled)
    check('12.3 provider title: marker now final with semantic source', finalMarker?.titleName === `${DATE}-真正主题`
      && finalMarker?.titleSource === 'semantic' && finalMarker?.title === '真正主题')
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

  // ---- 26. two title events back-to-back: serialized, final semantic wins ----
  {
    const h = await makeHarness()
    const session = makeSession('racecase')
    await fireAgent(h, session, 'fresh')
    // Both listener calls return synchronously; the per-session queue must
    // apply the fallback first, then upgrade to the semantic title.
    const first = fireTitle(h, session, '并发占位标题', { kind: 'fallback' })
    const second = fireTitle(h, session, '并发最终主题')
    await Promise.all([first, second])
    const titled = path.resolve(ROOT, `${DATE}-并发最终主题`)
    check('26.1 back-to-back titles: final semantic folder wins', await until(() => h.state.perSession.get('racecase') === titled)
      && !isDir(path.resolve(ROOT, `${DATE}-并发占位标题`)))
    check('26.2 back-to-back titles: no rename warnings', !h.calls.some(c => c[0] === 'warn'))
    check('26.3 back-to-back titles: marker final semantic', markerOf(titled)?.titleSource === 'semantic')
    h.cleanup()
  }

  // ---- 27. resume heals a legacy folder that its fallback title never named ----
  {
    const folder = path.resolve(ROOT, `${DATE}-session-healcase`)
    mkdirSync(path.join(folder, 'process'), { recursive: true })
    writeFileSync(path.join(folder, '.session-folder.json'), JSON.stringify({
      sessionId: 'healcase', createdAt: 1798792799975, dateSegment: DATE,
    }), 'utf8')
    const snapshot = { title: '请设计一个小学生简历展示网', source: { kind: 'fallback' }, messageSeqs: [14] }
    const h = await makeHarness({ projection: folder, titleSnapshot: snapshot })
    const session = makeSession('healcase')
    await fireAgent(h, session, 'resume')
    const healed = path.resolve(ROOT, `${DATE}-请设计一个小学生简历展示网`)
    check('27.1 resume legacy: existing unrenamed folder healed from current title', h.state.perSession.get('healcase') === healed
      && !isDir(folder) && isDir(path.join(healed, 'process')))
    check('27.2 resume legacy: marker provisional, ready for a later semantic upgrade', markerOf(healed)?.titleSource === 'fallback'
      && markerOf(healed)?.titleName === `${DATE}-请设计一个小学生简历展示网`)
    await fireTitle(h, session, '小学生简历展示网页设计')
    const titled = path.resolve(ROOT, `${DATE}-小学生简历展示网页设计`)
    check('27.3 resume legacy: later provider title still upgrades', await until(() => h.state.perSession.get('healcase') === titled)
      && !isDir(healed) && markerOf(titled)?.titleSource === 'semantic')
    h.cleanup()
  }

  // ---- 28. legacy marker without titleSource is already final ----
  {
    const folder = path.resolve(ROOT, `${DATE}-旧版已命名`)
    mkdirSync(path.join(folder, 'process'), { recursive: true })
    writeFileSync(path.join(folder, '.session-folder.json'), JSON.stringify({
      sessionId: 'legacyfinal', createdAt: 0, dateSegment: DATE, title: '旧版已命名', titleName: `${DATE}-旧版已命名`,
    }), 'utf8')
    const snapshot = { title: '新标题不该移动', source: { kind: 'provider' }, messageSeqs: [1] }
    const h = await makeHarness({ projection: folder, titleSnapshot: snapshot })
    const session = makeSession('legacyfinal')
    await fireAgent(h, session, 'resume')
    await fireTitle(h, session, '新标题不该移动')
    await sleep(60)
    check('28.1 legacy marker: no resume heal and no title-event move', h.ctx.workingDirectory.get(session) === folder
      && isDir(folder) && !isDir(path.resolve(ROOT, `${DATE}-新标题不该移动`)))
    h.cleanup()
  }

  // ---- 29. fallback then same-text semantic: no pointless move, marker finalized ----
  {
    const h = await makeHarness()
    const session = makeSession('samecase')
    await fireAgent(h, session, 'fresh')
    await fireTitle(h, session, '同一个标题', { kind: 'fallback' })
    const folder = path.resolve(ROOT, `${DATE}-同一个标题`)
    check('29.1 same title: fallback provisional folder', await until(() => h.state.perSession.get('samecase') === folder))
    const setsBefore = h.calls.filter(c => c[0] === 'set').length
    await fireTitle(h, session, '同一个标题')
    await sleep(60)
    check('29.2 same title: semantic finalizes marker without another set()',
      markerOf(folder)?.titleSource === 'semantic' && h.calls.filter(c => c[0] === 'set').length === setsBefore)
    h.cleanup()
  }

  // ---- 30. startup with a stale projection: marker recovery works for every source ----
  {
    const idFolder = path.resolve(ROOT, `${DATE}-session-startupheal`)
    mkdirSync(path.join(idFolder, 'process'), { recursive: true })
    writeFileSync(path.join(idFolder, 'process', 'work.txt'), 'kept', 'utf8')
    writeFileSync(path.join(idFolder, '.session-folder.json'), JSON.stringify({
      sessionId: 'startupheal', createdAt: 0, dateSegment: DATE,
    }), 'utf8')
    const snapshot = { title: '重启后的旧会话', source: { kind: 'fallback' }, messageSeqs: [1] }
    const h = await makeHarness({ projection: idFolder, titleSnapshot: snapshot })
    const session = makeSession('startupheal')
    // External move simulates a folder renamed while the durable projection was stale.
    renameSync(idFolder, path.resolve(ROOT, `${DATE}-外部改名`))
    await fireAgent(h, session, 'startup')
    const titled = path.resolve(ROOT, `${DATE}-重启后的旧会话`)
    check('30.1 startup stale: marker folder recovered and healed from snapshot', h.state.perSession.get('startupheal') === titled
      && isDir(titled) && readFileSync(path.join(titled, 'process', 'work.txt'), 'utf8') === 'kept')
    check('30.2 startup stale: no duplicate id folder created', !isDir(idFolder))
    check('30.3 startup stale: recovery log emitted', h.calls.some(c => c[0] === 'info' && c[1].includes('(recovered)')))
    h.cleanup()
  }

  // ---- 31. workspaces allowlist: exact + nested match, sibling prefix miss ----
  {
    const scope = path.resolve(ROOT, 'scope')
    const a = path.join(scope, 'a')
    const ab = path.join(scope, 'ab')
    const nested = path.join(a, 'nested')
    mkdirSync(nested, { recursive: true })
    mkdirSync(ab, { recursive: true })
    const h = await makeHarness({ projection: a, workspaces: [a] })
    const exact = makeSession('scopeexact', { cwd: a })
    await fireAgent(h, exact, 'fresh')
    const exactFolder = path.join(a, `${DATE}-scopeexact`)
    check('31.1 allowlist: exact workspace assigned', h.state.perSession.get('scopeexact') === exactFolder && isDir(exactFolder))
    check('31.2 allowlist: matched session gets prompt guidance', h.sectionText(exact).includes('private working subfolder') && h.sectionText(exact).includes('"process"'))
    const nestedSession = makeSession('scopenested', { cwd: nested })
    h.state.perSession.set('scopenested', nested)
    await fireAgent(h, nestedSession, 'fresh')
    const nestedFolder = path.join(nested, `${DATE}-scopenested`)
    check('31.3 allowlist: nested workspace matches', h.state.perSession.get('scopenested') === nestedFolder && isDir(nestedFolder))
    const sibling = makeSession('scopeprefix', { cwd: ab })
    h.state.perSession.set('scopeprefix', ab)
    await fireAgent(h, sibling, 'fresh')
    check('31.4 allowlist: path-segment boundary (a does not match ab)',
      !h.calls.some(c => c[0] === 'set' && c[1].includes('scopeprefix')) && !isDir(path.join(ab, `${DATE}-scopeprefix`)))
    check('31.5 allowlist: out-of-scope session prompt section is empty', h.sectionText(sibling) === '')
    const noWs = makeSession('scopenocwd', { cwd: undefined })
    check('31.6 allowlist: session without usable workspace gets no prompt guidance', h.sectionText(noWs) === '')
    h.cleanup()
  }

  // ---- 32. string form + empty list backward compatibility ----
  {
    const scope = path.resolve(ROOT, 'scope-string')
    mkdirSync(scope, { recursive: true })
    const h = await makeHarness({ projection: scope, workspaces: scope })
    const session = makeSession('scopestring', { cwd: scope })
    await fireAgent(h, session, 'fresh')
    const folder = path.join(scope, `${DATE}-scopestring`)
    check('32.1 allowlist string: accepted as one-entry list', h.state.perSession.get('scopestring') === folder && isDir(folder))
    check('32.2 allowlist string: no config warning', !h.calls.some(c => c[0] === 'warn'))
    h.cleanup()
    const hEmpty = await makeHarness({ projection: scope, workspaces: [], excludeWorkspaces: [] })
    const s2 = makeSession('scopeempty', { cwd: scope })
    await fireAgent(hEmpty, s2, 'fresh')
    check('32.3 empty lists: unrestricted like previous behavior',
      hEmpty.state.perSession.get('scopeempty') === path.join(scope, `${DATE}-scopeempty`) && !hEmpty.calls.some(c => c[0] === 'warn'))
    hEmpty.cleanup()
  }

  // ---- 33. excludeWorkspaces: exact + nested skipped, sibling prefix kept ----
  {
    const scope = path.resolve(ROOT, 'scope-exclude')
    const a = path.join(scope, 'a')
    const ab = path.join(scope, 'ab')
    const nested = path.join(a, 'nested')
    mkdirSync(nested, { recursive: true })
    mkdirSync(ab, { recursive: true })
    const h = await makeHarness({ projection: a, excludeWorkspaces: [a] })
    const exact = makeSession('exactexclude', { cwd: a })
    await fireAgent(h, exact, 'fresh')
    check('33.1 exclude: exact workspace skipped', !h.calls.some(c => c[0] === 'set') && !isDir(path.join(a, `${DATE}-exactexclude`)))
    check('33.2 exclude: prompt section empty for skipped workspace', h.sectionText(exact) === '')
    const nestedSession = makeSession('nestedexclude', { cwd: nested })
    h.state.perSession.set('nestedexclude', nested)
    await fireAgent(h, nestedSession, 'fresh')
    check('33.3 exclude: nested workspace skipped', !h.calls.some(c => c[0] === 'set') && !isDir(path.join(nested, `${DATE}-nestedexclude`)))
    const sibling = makeSession('siblingexclude', { cwd: ab })
    h.state.perSession.set('siblingexclude', ab)
    await fireAgent(h, sibling, 'fresh')
    const siblingFolder = path.join(ab, `${DATE}-siblingexclude`)
    check('33.4 exclude: sibling prefix workspace still assigned', h.state.perSession.get('siblingexclude') === siblingFolder && isDir(siblingFolder))
    check('33.5 exclude: allowed sibling keeps prompt section', h.sectionText(sibling).includes('private working subfolder'))
    h.cleanup()
  }

  // ---- 34. exclusion wins over allowlist ----
  {
    const scope = path.resolve(ROOT, 'scope-precedence')
    const a = path.join(scope, 'a')
    const ab = path.join(scope, 'ab')
    const nested = path.join(a, 'nested')
    mkdirSync(nested, { recursive: true })
    mkdirSync(ab, { recursive: true })
    const h = await makeHarness({ projection: a, workspaces: [scope], excludeWorkspaces: [a] })
    const exact = makeSession('precedencea', { cwd: a })
    await fireAgent(h, exact, 'fresh')
    check('34.1 precedence: exact allowlisted-but-excluded workspace skipped', !h.calls.some(c => c[0] === 'set') && !isDir(path.join(a, `${DATE}-precedencea`)))
    const nestedSession = makeSession('precedencenested', { cwd: nested })
    h.state.perSession.set('precedencenested', nested)
    await fireAgent(h, nestedSession, 'fresh')
    check('34.2 precedence: nested-under-excluded skipped', !h.calls.some(c => c[0] === 'set') && !isDir(path.join(nested, `${DATE}-precedencenested`)))
    const sibling = makeSession('precedenceab', { cwd: ab })
    h.state.perSession.set('precedenceab', ab)
    await fireAgent(h, sibling, 'fresh')
    const siblingFolder = path.join(ab, `${DATE}-precedenceab`)
    check('34.3 precedence: non-excluded sibling still allowed', h.state.perSession.get('precedenceab') === siblingFolder && isDir(siblingFolder) && h.sectionText(sibling).includes('private working subfolder'))
    h.cleanup()
  }

  // ---- 35. titles and resumes honor the allowlist; narrowing never renames old folders ----
  {
    const scope = path.resolve(ROOT, 'scope-title')
    const a = path.join(scope, 'a')
    mkdirSync(a, { recursive: true })
    const hAllowed = await makeHarness({ projection: a, workspaces: [a] })
    const session = makeSession('scopetitle', { cwd: a })
    await fireAgent(hAllowed, session, 'fresh')
    await fireTitle(hAllowed, session, '白名单内主题')
    const renamed = path.join(a, `${DATE}-白名单内主题`)
    check('35.1 allowlist: title still renames matched session', await until(() => hAllowed.state.perSession.get('scopetitle') === renamed) && isDir(renamed))
    hAllowed.cleanup()
    const other = path.join(scope, 'other')
    const hNarrow = await makeHarness({
      projection: renamed,
      workspaces: [other],
      titleSnapshot: { title: '不应移动', source: { kind: 'provider' }, messageSeqs: [1] },
    })
    const resume = makeSession('scopetitle', { cwd: a })
    await fireAgent(hNarrow, resume, 'resume')
    await fireTitle(hNarrow, resume, '不应移动')
    await sleep(60)
    check('35.2 narrowed allowlist: existing folder not touched on resume/title',
      hNarrow.state.projection === renamed && isDir(renamed) && !isDir(path.join(a, `${DATE}-不应移动`)))
    check('35.3 narrowed allowlist: no set() and prompt suppressed',
      !hNarrow.calls.some(c => c[0] === 'set') && hNarrow.sectionText(resume) === '')
    hNarrow.cleanup()
  }

  // ---- 36. invalid allowlist entries warn and fail closed; partial lists stay usable ----
  {
    const scope = path.resolve(ROOT, 'scope-invalid')
    const a = path.join(scope, 'a')
    mkdirSync(a, { recursive: true })
    const hBad = await makeHarness({ projection: a, workspaces: ['relative/path', '', 42, null] })
    const s = makeSession('badentries', { cwd: a })
    await fireAgent(hBad, s, 'fresh')
    const badWarns = hBad.calls.filter(c => c[0] === 'warn').map(c => c[1])
    check('36.1 invalid allowlist entries: fail closed',
      !hBad.calls.some(c => c[0] === 'set') && !isDir(path.join(a, `${DATE}-badentries`)))
    check('36.2 invalid allowlist entries: warning explains no usable path',
      badWarns.some(w => w.includes('config.workspaces has no usable absolute path') && w.includes('no workspace will receive a session folder')))
    check('36.3 invalid allowlist entries: prompt suppressed', hBad.sectionText(s) === '')
    hBad.cleanup()
    const hPartial = await makeHarness({ projection: a, workspaces: [a, 'relative', ''] })
    const sp = makeSession('partialentries', { cwd: a })
    await fireAgent(hPartial, sp, 'fresh')
    const partialFolder = path.join(a, `${DATE}-partialentries`)
    check('36.4 partial invalid entries: usable entry still applies',
      hPartial.state.perSession.get('partialentries') === partialFolder && isDir(partialFolder))
    check('36.5 partial invalid entries: warning counts ignored entries',
      hPartial.calls.some(c => c[0] === 'warn' && c[1].includes('config.workspaces ignored 2 unusable entries')))
    hPartial.cleanup()
  }

  // ---- 37. wrong config value types warn instead of failing silently ----
  {
    const scope = path.resolve(ROOT, 'scope-types')
    const a = path.join(scope, 'a')
    mkdirSync(a, { recursive: true })
    const hAllow = await makeHarness({ projection: a, workspaces: { path: a } })
    const s = makeSession('wrongallowtype', { cwd: a })
    await fireAgent(hAllow, s, 'fresh')
    check('37.1 wrong workspaces type: warns and stays unrestricted',
      hAllow.state.perSession.get('wrongallowtype') === path.join(a, `${DATE}-wrongallowtype`)
      && hAllow.calls.some(c => c[0] === 'warn'
        && c[1].includes('config.workspaces must be a string or an array of absolute paths')
        && c[1].includes('no allowlist applied; all workspaces stay eligible')))
    hAllow.cleanup()
    const hExclude = await makeHarness({ projection: a, excludeWorkspaces: true })
    const s2 = makeSession('wrongexcludetype', { cwd: a })
    await fireAgent(hExclude, s2, 'fresh')
    check('37.2 wrong excludeWorkspaces type: warns and excludes nothing',
      hExclude.state.perSession.get('wrongexcludetype') === path.join(a, `${DATE}-wrongexcludetype`)
      && hExclude.calls.some(c => c[0] === 'warn'
        && c[1].includes('config.excludeWorkspaces must be a string or an array of absolute paths')
        && c[1].includes('nothing excluded')))
    hExclude.cleanup()
  }

  // ---- 38. exclusion config warnings: all-invalid excludes nothing, partial still excludes ----
  {
    const scope = path.resolve(ROOT, 'scope-badexclude')
    const a = path.join(scope, 'a')
    mkdirSync(a, { recursive: true })
    const hBad = await makeHarness({ projection: a, excludeWorkspaces: ['relative', ''] })
    const s = makeSession('badxentries', { cwd: a })
    await fireAgent(hBad, s, 'fresh')
    const badFolder = path.join(a, `${DATE}-badxentries`)
    check('38.1 invalid exclusion entries: warn and exclude nothing',
      hBad.state.perSession.get('badxentries') === badFolder && isDir(badFolder) && hBad.sectionText(s).includes('private working subfolder')
      && hBad.calls.some(c => c[0] === 'warn'
        && c[1].includes('config.excludeWorkspaces has no usable absolute path')
        && c[1].includes('nothing will be excluded')))
    hBad.cleanup()
    const hPartial = await makeHarness({ projection: a, excludeWorkspaces: [a, 'relative', 7] })
    const sp = makeSession('partialxentries', { cwd: a })
    await fireAgent(hPartial, sp, 'fresh')
    check('38.2 partial invalid exclusion entries: valid exclusion applies and warning counts ignored entries',
      !hPartial.calls.some(c => c[0] === 'set')
      && !isDir(path.join(a, `${DATE}-partialxentries`))
      && hPartial.sectionText(sp) === ''
      && hPartial.calls.some(c => c[0] === 'warn' && c[1].includes('config.excludeWorkspaces ignored 2 unusable entries')))
    hPartial.cleanup()
  }

  // ---- 39. platform casing: macOS folds case, Linux keeps it significant ----
  {
    const macRoot = path.resolve(ROOT, 'platform-mac-case')
    const macUpper = `${macRoot.toUpperCase()}${path.sep}`
    await withPlatform('darwin', async () => {
      const h = await makeHarness({ projection: macRoot, workspaces: [macUpper] })
      const session = makeSession('maccase', { cwd: macRoot })
      await fireAgent(h, session, 'fresh')
      const folder = path.resolve(macRoot, `${DATE}-maccase`)
      check('39.1 macOS: case-insensitive allowlist match', h.state.perSession.get('maccase') === folder && isDir(folder))
      h.cleanup()
    })
    rmSync(macRoot, { recursive: true, force: true })
    const linuxRoot = path.resolve(ROOT, 'platform-linux-case')
    const linuxUpper = `${linuxRoot.toUpperCase()}${path.sep}`
    await withPlatform('linux', async () => {
      const h = await makeHarness({ projection: linuxRoot, workspaces: [linuxUpper] })
      const session = makeSession('linuxcase', { cwd: linuxRoot })
      await fireAgent(h, session, 'fresh')
      check('39.2 Linux: case-sensitive allowlist rejects different case',
        !h.calls.some(c => c[0] === 'set') && !isDir(path.resolve(linuxRoot, `${DATE}-linuxcase`)))
      h.cleanup()
    })
    rmSync(linuxRoot, { recursive: true, force: true })
  }

  // ---- 40. symlink/junction workspace matches its configured target in both directions ----
  {
    const linkBase = path.resolve(ROOT, 'scope-links')
    const realWs = path.join(linkBase, 'real')
    const realNested = path.join(realWs, 'nested')
    const linkWs = path.join(linkBase, 'link')
    mkdirSync(realNested, { recursive: true })
    let linkError
    try {
      symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      linkError = error
    }
    check('40.1 symlink/junction fixture created', linkError === undefined)
    if (linkError === undefined) {
      const hByLink = await makeHarness({ projection: realNested, workspaces: [linkWs] })
      const sReal = makeSession('symreal', { cwd: realNested })
      await fireAgent(hByLink, sReal, 'fresh')
      const folderReal = path.join(realNested, `${DATE}-symreal`)
      check('40.2 symlink allowlist: real nested workspace matches',
        hByLink.state.perSession.get('symreal') === folderReal && isDir(folderReal)
        && hByLink.sectionText(sReal).includes('private working subfolder'))
      await fireTitle(hByLink, sReal, '符号链接主题')
      const renamedReal = path.join(realNested, `${DATE}-符号链接主题`)
      check('40.3 symlink allowlist: title rename works in matched workspace',
        await until(() => hByLink.state.perSession.get('symreal') === renamedReal) && isDir(renamedReal))
      hByLink.cleanup()
      const hByReal = await makeHarness({ projection: linkWs, workspaces: [realWs] })
      const sLink = makeSession('symlink', { cwd: linkWs })
      await fireAgent(hByReal, sLink, 'fresh')
      const folderLink = path.resolve(linkWs, `${DATE}-symlink`)
      check('40.4 real allowlist: linked workspace matches',
        hByReal.state.perSession.get('symlink') === folderLink && isDir(folderLink)
        && hByReal.sectionText(sLink).includes('private working subfolder'))
      hByReal.cleanup()
    }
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
