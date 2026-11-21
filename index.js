/**
 * dsh-workspace-session-folders — a DeepSeek Harness host plugin.
 *
 * Every fresh top-level conversation gets a private folder inside its
 * workspace, and its working directory is switched there at creation time:
 *
 *   <workspace>/<YYYY-MM-DD>-<session id>/    (default: directly in the workspace)
 *   <workspace>/<rootName>/<YYYY-MM-DD>-<session id>/    (optional nesting via rootName)
 *     process/   process files and intermediate artifacts (default)
 *     output/    final deliverables (default)
 *
 * The folder name is deterministic from the session id, so the same session
 * keeps the same folder across clears and compactions, and the durable
 * 'working-directory/change' event committed by `ctx.workingDirectory.set`
 * restores the directory on resume without any plugin involvement.
 *
 * Assignment is skipped for: subagent children (they inherit the parent's
 * live working directory), resumed sessions (their directory state is
 * already durable), and sessions without an absolute workspace header cwd.
 * Shared tools and reusable assets stay in the workspace root.
 *
 * @module dsh-workspace-session-folders
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

/** Optional host services; the row stays dormant in profiles without them. */
export const inject = ['workingDirectory', 'systemPrompt']

/** '' (default) places session folders directly in the workspace; a name nests them one level. */
const DEFAULT_ROOT_NAME = ''
const DEFAULT_SUBFOLDERS = ['process', 'output']
/** Between FILE_REFERENCE (900) and TOOL_WRITE (1200) in the built-in section order table. */
const SECTION_ORDER = 950

/** Characters that must never appear inside a folder-name segment we build. */
const UNSAFE_SEGMENT = /[\u0000-\u001f<>:"/\\|?*\u007f]+/g

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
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
  const settings = {
    rootName: asSegment(config?.rootName, DEFAULT_ROOT_NAME),
    subfolders: asSegmentList(config?.subfolders, DEFAULT_SUBFOLDERS),
    readme: asBoolean(config?.readme, true),
    promptSection: asBoolean(config?.promptSection, true),
  }
  if (!asBoolean(config?.enabled, true)) {
    ctx.logger?.info?.('workspace-session-folders: disabled by config')
    return
  }

  /** Assign (or idempotently re-establish) one session's workspace folder. */
  const assign = async (agent, source, signal) => {
    // A resumed session's directory state is already durable in its log.
    if (source === 'resume') return
    const session = agent?.session
    const header = session?.header
    if (session === undefined || header === undefined) return
    // Subagent children inherit the parent's live working directory instead.
    if (header.origin === 'subagent') return
    const workspace = header.cwd
    if (typeof workspace !== 'string' || workspace === '' || !isAbsolute(workspace)) return
    // Only a session whose effective directory is still the untouched header
    // cwd: after our own set() — or any user change — the projection
    // diverges and this handler never reassigns.
    if (ctx.workingDirectory.get(session) !== workspace) return
    if (signal?.aborted) return

    const sessionFolderName = `${dateSegment(header.createdAt)}-${sessionSegment(session.id)}`
    // Default: directly inside the workspace; a configured rootName nests one level.
    const folder = settings.rootName === ''
      ? resolve(workspace, sessionFolderName)
      : resolve(workspace, settings.rootName, sessionFolderName)
    await mkdir(folder, { recursive: true })
    for (const subfolder of settings.subfolders) {
      await mkdir(join(folder, subfolder), { recursive: true })
    }
    if (settings.readme) {
      await writeReadmeIfAbsent(join(folder, 'README.md'), header, settings.subfolders)
    }
    // set() requires the folder to exist (created above) and durably commits
    // 'working-directory/change', so resume restores the directory alone.
    await ctx.workingDirectory.set(agent, folder, signal)
    ctx.logger?.info?.(`workspace-session-folders: session "${session.id}" -> ${folder}`)
  }

  const disposeListener = ctx.on('agent/created', async payload => {
    try {
      await assign(payload?.agent, payload?.source, payload?.signal)
    } catch (error) {
      // 'agent/created' is a serial broadcast: a rejection would fail agent
      // creation and skip later listeners, so this handler never throws.
      ctx.logger?.warn?.(`workspace-session-folders: session folder assignment failed: ${errorText(error)}`)
    }
  })

  let disposeSection
  if (settings.promptSection) {
    disposeSection = ctx.systemPrompt.section({
      name: 'workspace-session-folders',
      order: SECTION_ORDER,
      text: sectionText(settings.subfolders),
    })
    // Own the section's lifetime from this context as well.
    ctx.effect(() => disposeSection, 'workspace-session-folders.section()')
  }

  return () => {
    disposeListener()
    disposeSection?.()
  }
}
