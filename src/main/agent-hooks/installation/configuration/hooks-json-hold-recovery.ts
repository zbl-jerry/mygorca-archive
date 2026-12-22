import {
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync
} from 'node:fs'
import { copyFile, link, lstat, readdir, readlink, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ConcurrentFileEditError } from '../../../filesystem/concurrent-file-edit-guard'

export const HELD_INFIX = '.orca-hold.'
export const HELD_SUFFIX = '.held'
const ACTIVE_HOLD_WAIT_ATTEMPTS = 5
const ACTIVE_HOLD_WAIT_MS = 15
const STALE_HOLD_AGE_MS = 5_000

export const activeHeldPaths = new Set<string>()

export function isFsErrorCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  )
}

function parseHeldOwnerPid(fileName: string, prefix: string): number {
  const middle = fileName.slice(prefix.length, fileName.length - HELD_SUFFIX.length)
  const dotIndex = middle.indexOf('.')
  return dotIndex > 0 ? Number.parseInt(middle.slice(0, dotIndex), 10) : Number.NaN
}

function isHeldEntryActive(heldPath: string, pid: number, mtimeMs: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  if (pid === process.pid) {
    return activeHeldPaths.has(heldPath)
  }
  if (Date.now() - mtimeMs > STALE_HOLD_AGE_MS) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isFsErrorCode(error, 'EPERM')
  }
}

export function restoreHeldFileExclusivelySync(heldPath: string, targetPath: string): boolean {
  let restored = false
  try {
    linkSync(heldPath, targetPath)
    restored = true
  } catch (error) {
    if (isFsErrorCode(error, 'EEXIST')) {
      try {
        rmSync(heldPath, { force: true })
      } catch {
        // Best-effort cleanup of displaced copy when a live file already exists.
      }
      return false
    }
    if (isFsErrorCode(error, 'ENOTSUP', 'EXDEV', 'EPERM', 'EACCES')) {
      try {
        copyFileSync(heldPath, targetPath, constants.COPYFILE_EXCL)
        restored = true
      } catch (copyError) {
        if (!isFsErrorCode(copyError, 'EEXIST')) {
          throw copyError
        }
      }
    } else {
      throw error
    }
  }
  try {
    rmSync(heldPath, { force: true })
  } catch {
    // Best-effort cleanup after restore.
  }
  return restored
}

export async function restoreHeldFileExclusively(
  heldPath: string,
  targetPath: string
): Promise<boolean> {
  let restored = false
  try {
    await link(heldPath, targetPath)
    restored = true
  } catch (error) {
    if (isFsErrorCode(error, 'EEXIST')) {
      // A newer external save already landed at targetPath; keep it and drop the older held copy.
      await rm(heldPath, { force: true }).catch(() => undefined)
      return false
    }
    if (isFsErrorCode(error, 'ENOTSUP', 'EXDEV', 'EPERM', 'EACCES')) {
      try {
        await copyFile(heldPath, targetPath, constants.COPYFILE_EXCL)
        restored = true
      } catch (copyError) {
        if (!isFsErrorCode(copyError, 'EEXIST')) {
          // Retain heldPath as the only intact copy if restoration itself fails.
          throw copyError
        }
      }
    } else {
      throw error
    }
  }
  await rm(heldPath, { force: true }).catch(() => undefined)
  return restored
}

export type HeldRecoveryResult = 'none' | 'recovered' | 'cleaned' | 'active'

function resolveSyncTargetPath(configPath: string): string {
  try {
    if (!lstatSync(configPath).isSymbolicLink()) {
      return configPath
    }
    try {
      return realpathSync(configPath)
    } catch (error) {
      if (isFsErrorCode(error, 'ENOENT')) {
        return resolve(dirname(configPath), readlinkSync(configPath))
      }
      return configPath
    }
  } catch {
    return configPath
  }
}

/** Synchronously recovers any stranded held generation left by an abruptly terminated writer. */
export function recoverHeldHooksJsonSync(configPath: string): HeldRecoveryResult {
  const writePath = resolveSyncTargetPath(configPath)
  const dir = dirname(writePath)
  const prefix = `${basename(writePath)}${HELD_INFIX}`
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 'none'
  }
  const stranded: { path: string; mtimeMs: number }[] = []
  let hasActive = false
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(HELD_SUFFIX)) {
      continue
    }
    const fullPath = join(dir, name)
    let mtimeMs: number
    try {
      mtimeMs = statSync(fullPath).mtimeMs
    } catch {
      continue
    }
    if (isHeldEntryActive(fullPath, parseHeldOwnerPid(name, prefix), mtimeMs)) {
      hasActive = true
      continue
    }
    stranded.push({ path: fullPath, mtimeMs })
  }
  if (stranded.length > 0) {
    stranded.sort((left, right) => right.mtimeMs - left.mtimeMs)
    let recovered = false
    for (const entry of stranded) {
      try {
        if (restoreHeldFileExclusivelySync(entry.path, writePath)) {
          recovered = true
        }
      } catch {
        // Retain stranded copy if restore fails so no user configuration is lost.
      }
    }
    if (recovered) {
      return 'recovered'
    }
    if (!hasActive) {
      return 'cleaned'
    }
  }
  if (hasActive) {
    try {
      lstatSync(writePath)
      return 'none'
    } catch (error) {
      return isFsErrorCode(error, 'ENOENT') ? 'active' : 'none'
    }
  }
  return 'none'
}

/** Recovers any stranded held generation left by a terminated writer before reading or writing. */
export async function recoverHeldHooksJsonAsync(writePath: string): Promise<HeldRecoveryResult> {
  const dir = dirname(writePath)
  const prefix = `${basename(writePath)}${HELD_INFIX}`
  const names = await readdir(dir).catch(() => null)
  if (!names) {
    return 'none'
  }
  const stranded: { path: string; mtimeMs: number }[] = []
  let hasActive = false
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(HELD_SUFFIX)) {
      continue
    }
    const fullPath = join(dir, name)
    const info = await stat(fullPath).catch(() => null)
    if (!info) {
      continue
    }
    if (isHeldEntryActive(fullPath, parseHeldOwnerPid(name, prefix), info.mtimeMs)) {
      hasActive = true
      continue
    }
    stranded.push({ path: fullPath, mtimeMs: info.mtimeMs })
  }
  if (stranded.length > 0) {
    stranded.sort((left, right) => right.mtimeMs - left.mtimeMs)
    let recovered = false
    for (const entry of stranded) {
      try {
        if (await restoreHeldFileExclusively(entry.path, writePath)) {
          recovered = true
        }
      } catch {
        // Retain stranded copy if restore fails so no user configuration is lost.
      }
    }
    if (recovered) {
      return 'recovered'
    }
    if (!hasActive) {
      return 'cleaned'
    }
  }
  if (hasActive) {
    const exists = await lstat(writePath)
      .then(() => true)
      .catch((error: unknown) => !isFsErrorCode(error, 'ENOENT'))
    return exists ? 'none' : 'active'
  }
  return 'none'
}

/** Waits briefly for a live cross-process publisher and recovers any crashed hold before reading. */
export async function ensureHeldHooksJsonRecoveredAsync(
  configPath: string,
  writePath: string
): Promise<void> {
  for (let attempt = 0; attempt < ACTIVE_HOLD_WAIT_ATTEMPTS; attempt++) {
    if ((await recoverHeldHooksJsonAsync(writePath)) !== 'active') {
      return
    }
    await delay(ACTIVE_HOLD_WAIT_MS)
  }
  if ((await recoverHeldHooksJsonAsync(writePath)) === 'active') {
    throw new ConcurrentFileEditError(configPath)
  }
}

/** Recovers a dangling symlink's target if a crashed publisher stranded it in a held file. */
export async function recoverDanglingSymlinkHoldAsync(configPath: string): Promise<boolean> {
  const info = await lstat(configPath).catch(() => null)
  if (!info?.isSymbolicLink()) {
    return false
  }
  const rawTarget = await readlink(configPath).catch(() => null)
  if (!rawTarget) {
    return false
  }
  const targetPath = resolve(dirname(configPath), rawTarget)
  await ensureHeldHooksJsonRecoveredAsync(configPath, targetPath)
  return true
}
