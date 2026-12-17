import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDefinitiveAbsence } from '../../../shared/errors/definitive-filesystem-absence'
import { realFolderUnderRoot } from '../../filesystem/real-folder-under-root'
import {
  cleanedFileMode,
  readUtf8,
  replaceWhileUnchanged,
  restoreFileMode,
  sameFileMode
} from './acp-folder-context-replacement'

const header = (agentName: string) =>
  `<!-- Orca writes this file for ${agentName} chats in this folder; edits are replaced. -->`

const BLOCK_START = '<!-- orca:begin -->'
const BLOCK_END = '<!-- orca:end -->'

/** Orca's own file is replaced whole; a file the user wrote keeps their text and gets Orca's block. */
function withOrcaText(
  existing: string | null,
  rawText: string,
  agentName: string,
  preserveTrailing = false
): string {
  const text = rawText.replace(/<!--\s*orca:(begin|end)\s*-->/g, '')
  if (existing === null || existing.startsWith(header(agentName))) {
    return `${header(agentName)}\n\n${text}\n`
  }
  const block = `${BLOCK_START}\n${text}\n${BLOCK_END}`
  const range = orcaBlockRange(existing)
  if (range) {
    return existing.slice(0, range.start) + block + existing.slice(range.end)
  }
  const prefix = preserveTrailing ? existing : existing.trimEnd()
  // A bare trailing CR belongs to the user, not to the first separator newline.
  const separator = prefix.endsWith('\r') ? '\r\n\r\n' : '\n\n'
  return `${prefix}${separator}${block}\n`
}

function orcaBlock(existing: string | null): string | null {
  const range = existing === null ? null : orcaBlockRange(existing)
  return (range && existing?.slice(range.start, range.end).replaceAll('\r\n', '\n')) ?? null
}

function orcaBlockRange(existing: string): { start: number; end: number } | null {
  // Only markers alone on their lines count, so text that quotes them is left alone; the last
  // pair wins, so a stray one the user wrote earlier cannot swallow their text.
  const marks = [...existing.matchAll(/^<!-- orca:(begin|end) -->$/gm)]
  // Take the last begin that is followed by an end with no other begin between them.
  const start = marks.findLast((mark, i) => mark[1] === 'begin' && marks[i + 1]?.[1] === 'end')
  const end = start && marks[marks.indexOf(start) + 1]
  return start && end ? { start: start.index, end: end.index + end[0].length } : null
}

/** Writes Orca's text into `cwd`'s `path` whole, so the agent never reads a half-written file.
 *  A symlink on the way, or a file that cannot be read as UTF-8, stays untouched. The result is readable
 *  only by this host's user, a file the user wrote included, since it now carries the bot's
 *  instructions. An inheritable ACL the user set on the folder still applies on top of that. */
export async function writeFolderContextFile(
  cwd: string,
  path: string,
  agentName: string,
  text: string
): Promise<void> {
  const realCwd = await realpath(cwd).catch(() => cwd)
  const folders = dirname(path)
    .split(/[\\/]/)
    .filter((segment) => segment && segment !== '.')
  // A linked folder on the way would carry the bot's instructions somewhere else.
  if ((await realFolderUnderRoot(cwd, realCwd, folders)) === 'other') {
    return
  }
  const target = join(realCwd, path)
  await replaceWhileUnchanged(
    target,
    async () => {
      const info = await lstat(target).catch(() => null)
      if (!info) {
        await mkdir(dirname(target), { recursive: true })
        return null
      }
      // A link may point outside the folder or into a tracked file, so it is left as the user's.
      return info.isSymbolicLink() ? undefined : readUtf8(target).catch(() => undefined)
    },
    (existing) => withOrcaText(existing, text, agentName)
  )
}

/** Takes Orca's text back out of `cwd`'s `path`: deletes a file Orca wrote for `agentName`, or
 *  removes only Orca's block from a file the user wrote. A symlink, or a file that cannot be
 *  read as UTF-8, stays. */
export async function removeFolderContextFile(
  cwd: string,
  path: string,
  agentName: string
): Promise<void> {
  const target = join(await realpath(cwd).catch(() => cwd), path)
  await replaceWhileUnchanged(
    target,
    async () => {
      const info = await lstat(target).catch(() => null)
      return info?.isFile() ? readUtf8(target).catch(() => undefined) : undefined
    },
    (existing) => (existing === null ? undefined : withoutOrcaText(existing, agentName))
  )
}

/** Removes the whole Orca file (null), or the last managed block and its separator. */
function withoutOrcaText(
  existing: string,
  agentName: string,
  appended = false
): string | null | undefined {
  if (existing.startsWith(header(agentName))) {
    return null
  }
  const range = orcaBlockRange(existing)
  if (!range) {
    return undefined
  }
  const prefix = existing.slice(0, range.start)
  const end = range.end + (/^\r?\n/.exec(existing.slice(range.end))?.[0].length ?? 0)
  if (appended) {
    return prefix.replace(/(?:\r?\n){2}$/, '') + existing.slice(end)
  }
  const blankBefore = /(?:^|\n)(\r?\n)$/.exec(prefix)
  const blankAfter = /^\r?\n/.exec(existing.slice(end))
  const start =
    blankBefore && (end === existing.length || blankAfter)
      ? range.start - blankBefore[1].length
      : range.start
  return existing.slice(0, start) + existing.slice(end)
}

/** Temporarily installs rules while the agent snapshots them; restores the user's exact bytes if
 * they did not edit the file during the open. The caller serializes opens of the same folder. */
export async function placeFolderContextForOpen(
  cwd: string,
  path: string,
  agentName: string,
  text: string | null
): Promise<() => Promise<void>> {
  const folders = dirname(path).split(/[\\/]/)
  const target = join(cwd, path)
  let readMode: Stats | undefined
  const read = async () => {
    readMode = undefined
    if ((await realFolderUnderRoot(cwd, cwd, folders)) === 'other') {
      return undefined
    }
    try {
      const info = await lstat(target)
      if (!info.isFile()) {
        return undefined
      }
      readMode = process.platform === 'win32' ? undefined : info
    } catch (error) {
      if (isDefinitiveAbsence(error)) {
        return null
      }
      throw error
    }
    return readUtf8(target)
  }
  let original: string | null = null
  let originalMode: Stats | undefined
  let published: string | null = null
  let publishedFile: Stats | undefined
  let appended = false
  let hadOrcaText = false
  const installed = await replaceWhileUnchanged(
    target,
    read,
    (current) => {
      const base = current === null ? undefined : withoutOrcaText(current, agentName)
      hadOrcaText ||= base !== undefined
      original = base === undefined ? current : base
      originalMode = readMode
      appended = base === undefined
      // From the current file, so only Orca's last pair is replaced and an earlier one stays the user's.
      published = text === null ? original : withOrcaText(current ?? '', text, agentName, true)
      return (text === null && base === undefined) || (current === null && published === null)
        ? undefined
        : published
    },
    {
      prepare: async () => {
        if ((await realFolderUnderRoot(cwd, cwd, folders)) === 'missing') {
          await mkdir(dirname(target), { recursive: true })
        }
      },
      // Taking a stale block out adds no bot text, so the file keeps its current mode.
      mode: () => (text === null ? readMode : undefined),
      snapshot: () => readMode,
      ...(text !== null && process.platform !== 'win32'
        ? {
            capture: (info: Stats) => {
              publishedFile = info
            }
          }
        : {})
    }
  )
  if (!installed && (text !== null || hadOrcaText)) {
    throw new Error(`${agentName} could not publish this chat's standing instructions safely`)
  }
  return async () => {
    if (text === null) {
      return
    }
    const ownedBlock = orcaBlock(published)
    const originalBlock = orcaBlock(original)
    // Left as it is: the mode of a file without bot text, or null when its block was edited.
    let keptMode: Stats | null | undefined
    const removed = await replaceWhileUnchanged(
      target,
      read,
      (current) => {
        if (current === published) {
          return original
        }
        const block = orcaBlock(current)
        if (current !== null && block !== null && block === ownedBlock) {
          return withoutOrcaText(current, agentName, appended)
        }
        // An edited block may still hold bot text: leave its mode alone and report failed cleanup.
        keptMode = block !== null && block !== originalBlock ? null : readMode
        return undefined
      },
      {
        mode: () => cleanedFileMode(readMode, publishedFile, originalMode),
        snapshot: () => readMode
      }
    )
    if (!removed || keptMode === null) {
      throw new Error(`${agentName} could not remove this chat's standing instructions safely`)
    }
    // A save into Orca's file without the block still has the metadata Orca published with; a file
    // that replaced Orca's stays as it is.
    const cleanMode = cleanedFileMode(keptMode, publishedFile, originalMode)
    if (keptMode && cleanMode && cleanMode !== keptMode) {
      const file = await open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
      try {
        const info = await file.stat()
        if (sameFileMode(keptMode, info) && keptMode.ctimeMs === info.ctimeMs) {
          await restoreFileMode(file, cleanMode)
        }
      } finally {
        await file.close()
      }
    }
  }
}
