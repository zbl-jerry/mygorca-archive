import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { copyFile, link, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises'
import { isHardLinkUnsupported } from '../../filesystem/hard-link-unsupported-error'
import { errnoCodeOrUnknown } from '../../../shared/errors/errno-code'

type FileMode = Pick<Stats, 'mode' | 'uid' | 'gid'>

export function sameFileMode(a: Stats | undefined, b: Stats | undefined): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.mode === b.mode &&
      a.uid === b.uid &&
      a.gid === b.gid)
  )
}

/** What `current` should have once Orca's text is out. The file Orca staged gets back each of the
 *  original owner and group it still lacks, and the original mode only if nothing was changed, so
 *  a new owner or group never gains the original bits. Any other file keeps its own. */
export function cleanedFileMode(
  current: Stats | undefined,
  staged: Stats | undefined,
  original: Stats | undefined
): FileMode | undefined {
  if (
    !current ||
    !staged ||
    !original ||
    current.dev !== staged.dev ||
    current.ino !== staged.ino
  ) {
    return current
  }
  return {
    mode: sameFileMode(current, staged) ? original.mode : current.mode,
    uid: current.uid === staged.uid ? original.uid : current.uid,
    gid: current.gid === staged.gid ? original.gid : current.gid
  }
}

/** If ownership cannot be restored, keep owner access (at least read) but no group or other bits. */
export async function restoreFileMode(
  file: FileHandle,
  { mode, uid, gid }: FileMode
): Promise<void> {
  const notOwned = await file.chown(uid, gid).catch(() => true)
  await file.chmod(notOwned ? (mode & 0o700) | 0o400 : mode & 0o777)
}

const UPDATE_PASSES = 3

/** Retries from the latest save if a comparison finds changed text or sampled metadata. `read`
 *  returns null for absence or undefined to leave the file alone. `next` returns null to delete
 *  or undefined for no change. Staging is private unless `mode` names the metadata to apply. */
export async function replaceWhileUnchanged(
  target: string,
  read: () => Promise<string | null | undefined>,
  next: (current: string | null) => string | null | undefined,
  {
    prepare,
    mode,
    snapshot,
    capture
  }: {
    prepare?: () => Promise<void>
    mode?: () => FileMode | undefined
    snapshot?: () => Stats | undefined
    capture?: (info: Stats) => void
  } = {}
): Promise<boolean> {
  for (let pass = 0; pass < UPDATE_PASSES; pass++) {
    const current = await read()
    if (current === undefined) {
      return false
    }
    // Rewritten even when equal, so a file made readable by others again goes back to 0600.
    const content = next(current)
    if (content === undefined) {
      return true
    }
    const observed = snapshot?.()
    await prepare?.()
    const unchanged = async () => (await read()) === current && sameFileMode(observed, snapshot?.())
    if (await publishIfUnchanged(target, current === null, content, unchanged, mode?.(), capture)) {
      return true
    }
  }
  return false
}

/** A replacement never displaces the file before comparison. Node cannot make the final rename
 *  or removal conditional, so a save after the final comparison can still be replaced. */
async function publishIfUnchanged(
  target: string,
  absent: boolean,
  content: string | null,
  unchanged: () => Promise<boolean>,
  mode?: FileMode,
  capture?: (info: Stats) => void
): Promise<boolean> {
  if (content === null) {
    if (!(await unchanged())) {
      return false
    }
    await rm(target, { force: true })
    return true
  }
  if (!(await unchanged())) {
    return false
  }
  const staged = `${target}.${randomUUID()}`
  const file = await open(staged, 'wx', 0o600)
  try {
    try {
      await file.writeFile(content)
      if (mode !== undefined) {
        await restoreFileMode(file, mode)
      }
      // Sample our inode before rename, not whatever might subsequently occupy the target name.
      if (capture && !absent) {
        capture(await file.stat())
      }
    } finally {
      await file.close()
    }
    if (absent) {
      return await createFrom(staged, target)
    }
    if (!(await unchanged())) {
      return false
    }
    await rename(staged, target)
    return true
  } finally {
    await rm(staged, { force: true }).catch(() => undefined)
  }
}

/** Links `staged` in as `target` only when no file took that name first. */
async function createFrom(staged: string, target: string): Promise<boolean> {
  try {
    await link(staged, target)
    return true
  } catch (error) {
    if (errnoCodeOrUnknown(error) === 'EEXIST') {
      return false
    }
    if (!isHardLinkUnsupported(error)) {
      throw error
    }
  }
  try {
    await copyFile(staged, target, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if (errnoCodeOrUnknown(error) === 'EEXIST') {
      return false
    }
    throw error
  }
}

/** Undefined for bytes that aren't UTF-8: written back as text they would come out changed. */
export async function readUtf8(path: string): Promise<string | undefined> {
  const bytes = await readFile(path)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}
