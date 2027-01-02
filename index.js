/**
 * dsh-workspace-session-folders — a DeepSeek Harness host plugin.
 *
 * Every fresh top-level conversation gets a private folder inside its
 * workspace, and its working directory is switched there at creation time:
 *
 *   <workspace>/<YYYY-MM-DD>-<session id>/    (default: directly in the workspace)
 *   <workspace>/<rootName>/<YYYY-MM-DD>-<session id>/    (optional nesting)
 *     process/   process files and intermediate artifacts (default)
 *     output/    final deliverables (default)
 *
 * When the session's title lands, the folder is renamed to match the
 * conversation:
 *
 *   <workspace>/<YYYY-MM-DD>-<topic title>/
 *     e.g.  2026-12-03-墨水屏阅读器定制系统/
 *
 * Titles arrive as durable `session/title` events. A deterministic fallback
 * (first words of the first prompt) names the folder provisionally, so the
 * folder is already meaningful even when the asynchronous semantic-title
 * request fails; when the semantic title (LLM or user rename) lands later,
 * the folder is renamed once more to the final topic. After a semantic title
 * has named the folder, later title changes never move an in-use path.
 * Folders carry a `.session-folder.json` marker recording their owning
 * session; the marker also lets a resumed, cleared, or compacted session
 * recover its real folder when the durable working-directory event was folded
 * away or a rename was interrupted, instead of creating a duplicate. On
 * resume, a legacy unrenamed folder whose session already has a title is
 * healed the same way.
 *
 * Assignment is skipped for subagent children (they inherit the parent's live
 * working directory), sessions without an absolute workspace header cwd, and
 * (when configured) sessions whose workspace is outside the allowlist or
 * inside an exclusion list. Shared tools and reusable assets stay in the
 * workspace root.
 *
 * @module dsh-workspace-session-folders
 */

import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

/** Optional host services; the row stays dormant in profiles without them. */
export const inject = ['workingDirectory', 'systemPrompt', 'sessionTitle']

/** '' (default) places session folders directly in the workspace; a name nests them one level. */
const DEFAULT_ROOT_NAME = ''
const DEFAULT_SUBFOLDERS = ['process', 'output']
/** Between FILE_REFERENCE (900) and TOOL_WRITE (1200) in the built-in section order table. */
const SECTION_ORDER = 950
/** Folder-name cap for the topic-title segment, in Unicode code points. */
const DEFAULT_MAX_TITLE_LENGTH = 64
/** Config values outside this inclusive range fall back to the default. */
const MAX_TITLE_LENGTH_LIMIT = 256
/** Collision suffix budget: title, title-2, … title-99. */
const MAX_COLLISION_ATTEMPTS = 99

/** Characters that must never appear inside a folder-name segment we build. */
const UNSAFE_SEGMENT = /[\u0000-\u001f<>:"/\\|?*\u007f]+/g

/** Per-folder ownership marker: which session a folder belongs to. */
const MARKER_NAME = '.session-folder.json'

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/** Configured topic-title segment cap, clamped to a sane inclusive range. */
function asTitleLength(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_MAX_TITLE_LENGTH
  if (value < 1 || value > MAX_TITLE_LENGTH_LIMIT) return DEFAULT_MAX_TITLE_LENGTH
  return value
}

/** One safe single path segment; unusable values fall back. */
function asSegment(value, fallback) {
  if (typeof value !== 'string') return fallback
  const cleaned = value.replace(UNSAFE_SEGMENT, '').trim().replace(/^[. ]+|[. ]+$/g, '')
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

/** A safe segment list; an array is honored (empty means none), other types fall back. */
function asSegmentList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return value.map(item => asSegment(item, '')).filter(item => item !== '')
}

/** Filesystem-safe folder name for a session id. */
function sessionSegment(sessionId) {
  const cleaned = String(sessionId ?? '').replace(UNSAFE_SEGMENT, '_').trim()
  return cleaned === '' ? 'session' : cleaned.slice(0, 80)
}

/**
 * Filesystem-safe folder-name segment for a session title: unsafe characters
 * and runs of whitespace collapse, edge dots/spaces strip, and the result
 * caps at the configured code-point budget. Empty when nothing usable stands.
 */
function titleSegment(title, maxLength) {
  if (typeof title !== 'string') return ''
  const cleaned = title.replace(UNSAFE_SEGMENT, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '')
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return ''
  return [...cleaned].slice(0, maxLength).join('')
}

/** Local-calendar `YYYY-MM-DD` for a session header creation timestamp. */
function dateSegment(epochMs) {
  const date = new Date(Number.isFinite(epochMs) ? epochMs : Date.now())
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function errorText(error) {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`
  return String(error)
}

/** Windows and macOS's default filesystems compare paths case-insensitively. */
function isCaseInsensitivePlatform(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * Normalized absolute path key for workspace scoping. Relative, blank, and
 * NUL-containing values are unusable. Trailing separators are stripped except
 * on a filesystem root; comparison is case-insensitive on Windows and macOS.
 */
function workspaceKey(value, platform = process.platform) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0') || !isAbsolute(value)) return undefined
  let key = resolve(value)
  const { root } = parse(key)
  while (key.length > root.length && key.endsWith(sep)) key = key.slice(0, -1)
  return isCaseInsensitivePlatform(platform) ? key.toLowerCase() : key
}

/**
 * Comparison keys for a path: the lexical path plus, when the path already
 * exists, its canonical real path. The latter lets symlinked/junctioned
 * workspace paths match their configured target (and vice versa).
 */
function workspaceKeys(value, platform = process.platform) {
  const lexical = workspaceKey(value, platform)
  if (lexical === undefined) return []
  const keys = [lexical]
  try {
    const real = workspaceKey(realpathSync.native(value), platform)
    if (real !== undefined && !keys.includes(real)) keys.push(real)
  } catch {
    // Missing or inaccessible paths fall back to lexical matching.
  }
  return keys
}

/**
 * Parse an allowlist/exclusion config value. `keys === undefined` means
 * unrestricted (omitted, null, or []), while an empty array means a non-empty
 * config had no usable entries and must fail closed (no match).
 */
function parseWorkspaceConfig(value) {
  if (value === undefined || value === null) {
    return { keys: undefined, invalidRootType: false, invalidEntries: 0 }
  }
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : undefined
  if (list === undefined) {
    return { keys: undefined, invalidRootType: true, invalidEntries: 0 }
  }
  if (list.length === 0) {
    return { keys: undefined, invalidRootType: false, invalidEntries: 0 }
  }
  const keys = []
  let invalidEntries = 0
  for (const entry of list) {
    const entryKeys = workspaceKeys(entry)
    if (entryKeys.length === 0) {
      invalidEntries += 1
      continue
    }
    for (const key of entryKeys) {
      if (!keys.includes(key)) keys.push(key)
    }
  }
  return { keys, invalidRootType: false, invalidEntries }
}

/** True when a session workspace equals or descends from one configured key. */
function matchesWorkspaceList(workspace, keys) {
  if (keys.length === 0) return false
  const candidates = workspaceKeys(workspace)
  return candidates.some(candidate => keys.some(key => (
    candidate === key || candidate.startsWith(key.endsWith(sep) ? key : `${key}${sep}`)
  )))
}

/** True when the path exists (file or directory). */
async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Read and validate one folder's ownership marker; undefined when absent or unusable. */
async function readMarker(folder) {
  try {
    const parsed = JSON.parse(await readFile(join(folder, MARKER_NAME), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId === '') return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** (Re)write one folder's ownership marker. */
async function writeMarker(folder, record) {
  await writeFile(join(folder, MARKER_NAME), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

/** Model-facing guidance rendered near the other workspace sections. */
function sectionText(subfolders) {
  const lines = [
    'Session workspace folders: this conversation has a private working subfolder inside the workspace, and the current working directory is already set to it.',
    'Keep every file this conversation creates inside that session folder.',
  ]
  if (subfolders.length >= 2) {
    lines.push(`Save process files and intermediate artifacts under "${subfolders[0]}" and final deliverables under "${subfolders[1]}".`)
  } else if (subfolders.length === 1) {
    lines.push(`Save both process files and final deliverables under "${subfolders[0]}".`)
  } else {
    lines.push('Save both process files and final deliverables directly inside the session folder.')
  }
  lines.push('Do not write into the workspace root or into another session folder. Shared, reusable assets that are not specific to this conversation may go to the workspace root.')
  return lines.join('\n')
}

/** One README stub per session folder; an existing file is never overwritten. */
async function writeReadmeIfAbsent(filePath, header, subfolders) {
  const lines = [
    `# Session workspace ${sessionSegment(header.id)}`,
    '',
    `Created ${dateSegment(header.createdAt)} — private folder for one conversation.`,
    'Files created in that conversation stay here so sessions remain isolated.',
    '',
  ]
  if (subfolders.length >= 2) {
    lines.push(`- \`${subfolders[0]}/\` — process files and intermediate artifacts`)
    lines.push(`- \`${subfolders[1]}/\` — final deliverables`)
  } else if (subfolders.length === 1) {
    lines.push(`- \`${subfolders[0]}/\` — process files and final deliverables`)
  }
  lines.push('', 'Shared, reusable assets can live in the workspace root.')
  try {
    await writeFile(filePath, lines.join('\n'), { flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
}

export function apply(ctx, config) {
  const workspaceScope = parseWorkspaceConfig(config?.workspaces)
  const excludeScope = parseWorkspaceConfig(config?.excludeWorkspaces)
  const settings = {
    rootName: asSegment(config?.rootName, DEFAULT_ROOT_NAME),
    subfolders: asSegmentList(config?.subfolders, DEFAULT_SUBFOLDERS),
    readme: asBoolean(config?.readme, true),
    promptSection: asBoolean(config?.promptSection, true),
    titleNaming: asBoolean(config?.titleNaming, true),
    maxTitleLength: asTitleLength(config?.maxTitleLength),
    workspaces: workspaceScope.keys,
    excludeWorkspaces: excludeScope.keys,
  }
  if (!asBoolean(config?.enabled, true)) {
    ctx.logger?.info?.('workspace-session-folders: disabled by config')
    return
  }

  const warnWorkspaceConfig = (name, parsed) => {
    const prefix = `workspace-session-folders: config.${name}`
    if (parsed.invalidRootType) {
      const effect = name === 'workspaces' ? 'no allowlist applied; all workspaces stay eligible' : 'nothing excluded'
      ctx.logger?.warn?.(`${prefix} must be a string or an array of absolute paths; ignoring it (${effect})`)
      return
    }
    if (parsed.keys === undefined) return
    if (parsed.keys.length === 0) {
      const effect = name === 'workspaces' ? 'no workspace will receive a session folder' : 'nothing will be excluded'
      ctx.logger?.warn?.(`${prefix} has no usable absolute path; ${effect}`)
    } else if (parsed.invalidEntries > 0) {
      const entry = parsed.invalidEntries === 1 ? 'entry' : 'entries'
      ctx.logger?.warn?.(`${prefix} ignored ${parsed.invalidEntries} unusable ${entry} (expected absolute paths)`)
    }
  }
  warnWorkspaceConfig('workspaces', workspaceScope)
  warnWorkspaceConfig('excludeWorkspaces', excludeScope)

  /** Allowlist must match; an exclusion always wins over it. */
  const isAllowedWorkspace = workspace => {
    if (settings.workspaces !== undefined && !matchesWorkspaceList(workspace, settings.workspaces)) return false
    if (settings.excludeWorkspaces !== undefined && matchesWorkspaceList(workspace, settings.excludeWorkspaces)) return false
    return true
  }

  /**
   * Live top-level agents by session id, so a `session/title` event (which
   * carries only the session) can re-point that agent's working directory.
   * Only used by the title-naming flow; cleared on session/disposed.
   */
  const agents = new Map()

  /**
   * Serialize title application per session. DSH emits the fallback title and
   * may emit the semantic title moments later; without a queue both handlers
   * could read the same pre-rename marker and race two renames.
   */
  const titleTasks = new Map()

  /**
   * Locate this session's existing folder by its marker under the base. Only
   * plugin-created folders carry markers, and every folder this plugin builds
   * starts with the session's creation date, which keeps the scan cheap.
   */
  const findMarkerFolder = async (base, sessionId, created) => {
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch {
      return undefined
    }
    const prefix = `${created}-`
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
      const folder = join(base, entry.name)
      const marker = await readMarker(folder)
      if (marker !== undefined && marker.sessionId === sessionId) return folder
    }
    return undefined
  }

  /** Assign (or idempotently recover) one session's workspace folder. */
  const assign = async (agent, source, signal) => {
    const session = agent?.session
    const header = session?.header
    if (session === undefined || header === undefined) return
    // Subagent children inherit the parent's live working directory instead.
    if (header.origin === 'subagent') return
    const workspace = header.cwd
    if (typeof workspace !== 'string' || workspace === '' || !isAbsolute(workspace)) return
    if (!isAllowedWorkspace(workspace)) return
    if (signal?.aborted) return
    // Default: directly inside the workspace; a configured rootName nests one level.
    const base = settings.rootName === '' ? workspace : resolve(workspace, settings.rootName)
    const created = dateSegment(header.createdAt)

    // Durable state intact: the projection already points at an existing
    // directory other than the untouched workspace (our own earlier set(), or
    // any user change) — leave it alone. This covers most resumes and never
    // stomps a user-set directory.
    const current = ctx.workingDirectory.get(session)
    if (typeof current === 'string' && current !== workspace && existsSync(current)) return

    // The projection is the untouched workspace or a stale/missing path: a
    // clear/compact folded our change away, a rename was interrupted or done
    // outside the plugin, or the app restarted on a stale snapshot. Recover
    // the session's real folder from its marker instead of creating a
    // duplicate — brand-new sessions cannot have a marker yet.
    const recovered = await findMarkerFolder(base, session.id, created)
    if (recovered !== undefined) {
      for (const subfolder of settings.subfolders) {
        await mkdir(join(recovered, subfolder), { recursive: true })
      }
      await ctx.workingDirectory.set(agent, recovered, signal)
      ctx.logger?.info?.(`workspace-session-folders: session "${session.id}" -> ${recovered} (recovered)`)
      return
    }

    const sessionFolderName = `${created}-${sessionSegment(session.id)}`
    const folder = resolve(base, sessionFolderName)
    await mkdir(folder, { recursive: true })
    for (const subfolder of settings.subfolders) {
      await mkdir(join(folder, subfolder), { recursive: true })
    }
    // The marker records folder ownership; it drives the topic-title rename
    // and every later recovery of this folder.
    await writeMarker(folder, { sessionId: session.id, createdAt: header.createdAt, dateSegment: created })
    if (settings.readme) {
      await writeReadmeIfAbsent(join(folder, 'README.md'), header, settings.subfolders)
    }
    // set() requires the folder to exist (created above) and durably commits
    // 'working-directory/change', so resume restores the directory alone.
    await ctx.workingDirectory.set(agent, folder, signal)
    ctx.logger?.info?.(`workspace-session-folders: session "${session.id}" -> ${folder}`)
  }

  /**
   * Rename one session's folder to its title. The marker proves folder
   * ownership (a user-set directory is never touched). `titleName` plus
   * `titleSource` in the marker make the final rename once-only: a fallback
   * name is provisional and may be upgraded once by a semantic title, while a
   * semantic name (or a legacy marker without `titleSource`) never moves again.
   */
  const applyTitle = async (session, data) => {
    const title = typeof data?.title === 'string' ? data.title : ''
    if (title.trim() === '') return
    const workspace = session?.header?.cwd
    if (typeof workspace !== 'string' || workspace === '' || !isAbsolute(workspace) || !isAllowedWorkspace(workspace)) return
    const titleSource = data?.source?.kind === 'fallback' ? 'fallback' : 'semantic'
    const agent = agents.get(session?.id)
    if (agent === undefined) return
    const current = ctx.workingDirectory.get(session)
    // Never touch the workspace root: assignment has not landed yet (the
    // workspace carries no marker of ours), or the session never got one.
    if (typeof current !== 'string' || current === '' || current === session.header?.cwd) return
    const marker = await readMarker(current)
    if (marker === undefined || marker.sessionId !== session.id) return
    if (marker.titleName !== undefined) {
      // Final names stay put; only a provisional fallback name may be upgraded.
      if (!(titleSource === 'semantic' && marker.titleSource === 'fallback')) return
    }

    const created = typeof marker.dateSegment === 'string' && marker.dateSegment !== ''
      ? marker.dateSegment
      : dateSegment(session.header?.createdAt)
    const titlePart = titleSegment(title, settings.maxTitleLength)
    if (titlePart === '') return

    const parent = dirname(current)
    let target = resolve(parent, `${created}-${titlePart}`)
    if (target !== current && await pathExists(target)) {
      // Another session (or a stray file) took the name first: suffix it.
      target = undefined
      for (let attempt = 2; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
        const candidate = resolve(parent, `${created}-${titlePart}-${attempt}`)
        if (!(await pathExists(candidate))) {
          target = candidate
          break
        }
      }
      if (target === undefined) {
        ctx.logger?.warn?.(`workspace-session-folders: session "${session.id}" title name "${created}-${titlePart}" is taken; keeping "${basename(current)}"`)
        return
      }
    }

    if (target !== current) {
      try {
        await rename(current, target)
      } catch (error) {
        // e.g. EBUSY while a shell still holds the folder as its working
        // directory: keep the old name; the next title event retries.
        ctx.logger?.warn?.(`workspace-session-folders: renaming "${current}" failed: ${errorText(error)}`)
        return
      }
      for (const subfolder of settings.subfolders) {
        await mkdir(join(target, subfolder), { recursive: true })
      }
    }
    await writeMarker(target, { ...marker, title, titleName: basename(target), titleSource, renamedAt: Date.now() })
    if (target !== current) {
      // Re-point the durable working directory at the renamed folder.
      await ctx.workingDirectory.set(agent, target)
      ctx.logger?.info?.(`workspace-session-folders: session "${session.id}" folder renamed -> ${target}`)
    }
  }

  /** Queue one title event behind earlier title work for the same session. */
  const enqueueTitle = (session, data) => {
    const id = session?.id
    if (typeof id !== 'string' || id === '') return
    const run = async () => {
      try {
        await applyTitle(session, data)
      } catch (error) {
        ctx.logger?.warn?.(`workspace-session-folders: session folder rename failed: ${errorText(error)}`)
      }
    }
    const previous = titleTasks.get(id) ?? Promise.resolve()
    const next = previous.then(run, run)
    titleTasks.set(id, next)
    void next.finally(() => {
      if (titleTasks.get(id) === next) titleTasks.delete(id)
    })
  }

  const disposeListener = ctx.on('agent/created', async payload => {
    const agent = payload?.agent
    // Track live top-level agents for the title-naming flow (subagents never
    // receive session titles of their own).
    if (settings.titleNaming && agent?.session !== undefined && agent.session.header?.origin !== 'subagent') {
      agents.set(agent.session.id, agent)
    }
    try {
      await assign(agent, payload?.source, payload?.signal)
      // Heal a folder whose session already has a title but was never renamed
      // (e.g. an older plugin version skipped its fallback title, or a shell
      // blocked the rename when the title landed). Fresh sessions have no
      // title yet, so this is a no-op there.
      if (settings.titleNaming) {
        const snapshot = ctx.sessionTitle?.get?.(agent?.session)
        if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') {
          await applyTitle(agent.session, snapshot)
        }
      }
    } catch (error) {
      // 'agent/created' is a serial broadcast: a rejection would fail agent
      // creation and skip later listeners, so this handler never throws.
      ctx.logger?.warn?.(`workspace-session-folders: session folder assignment failed: ${errorText(error)}`)
    }
  })

  let disposeTitleListener
  let disposeDisposedListener
  if (settings.titleNaming) {
    // 'session/event' is a fire-and-forget emit: the handler stays contained.
    disposeTitleListener = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'session/title') return
      enqueueTitle(session, event.data)
    })
    disposeDisposedListener = ctx.on('session/disposed', session => {
      agents.delete(session?.id)
    })
  }

  let disposeSection
  if (settings.promptSection) {
    disposeSection = ctx.systemPrompt.section({
      name: 'workspace-session-folders',
      order: SECTION_ORDER,
      text: context => {
        const session = context?.session
        if (session !== undefined) {
          const workspace = session?.header?.cwd
          if (typeof workspace !== 'string' || workspace === '' || !isAbsolute(workspace) || !isAllowedWorkspace(workspace)) return ''
        }
        return sectionText(settings.subfolders)
      },
    })
    // Own the section's lifetime from this context as well.
    ctx.effect(() => disposeSection, 'workspace-session-folders.section()')
  }

  return () => {
    disposeListener()
    disposeTitleListener?.()
    disposeDisposedListener?.()
    disposeSection?.()
    agents.clear()
    titleTasks.clear()
  }
}
