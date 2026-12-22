import { randomUUID } from 'node:crypto'
import { link, lstat, open, readFile, readlink, rename, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { ConcurrentFileEditError } from '../../../filesystem/concurrent-file-edit-guard'
import {
  activeHeldPaths,
  ensureHeldHooksJsonRecoveredAsync,
  HELD_INFIX,
  HELD_SUFFIX,
  isFsErrorCode,
  restoreHeldFileExclusively,
  restoreHeldFileExclusivelySync
} from './hooks-json-hold-recovery'

export {
  ensureHeldHooksJsonRecoveredAsync,
  recoverDanglingSymlinkHoldAsync,
  recoverHeldHooksJsonAsync,
  recoverHeldHooksJsonSync
} from './hooks-json-hold-recovery'

const WINDOWS_RENAME_ATTEMPTS = 6

type FileIdentity = { dev: bigint; ino: bigint }

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino
}

async function inspectFallbackPath(
  writePath: string,
  created: FileIdentity
): Promise<'same' | 'replaced' | 'missing' | 'unknown'> {
  const current = await lstat(writePath, { bigint: true }).catch((error: unknown) =>
    isFsErrorCode(error, 'ENOENT') ? null : undefined
  )
  if (current === null) {
    return 'missing'
  }
  if (current === undefined || created.ino === 0n || current.ino === 0n) {
    return 'unknown'
  }
  return current.isFile() && sameFileIdentity(current, created) ? 'same' : 'replaced'
}

async function writeExclusiveFallback(
  writePath: string,
  serialized: string,
  mode: number
): Promise<'published' | 'conflict'> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let createdIdentity: FileIdentity | null = null
  try {
    handle = await open(writePath, 'wx', process.platform === 'win32' ? undefined : mode)
    const stats = await handle.stat({ bigint: true })
    createdIdentity = { dev: stats.dev, ino: stats.ino }
    await handle.writeFile(serialized, 'utf8')
    if (process.platform !== 'win32') {
      await handle.chmod(mode)
    }
    // Verify while handle stays open so the OS cannot recycle our inode underneath us.
    const state = await inspectFallbackPath(writePath, createdIdentity)
    await handle.close()
    handle = undefined
    return state === 'replaced' || state === 'missing' ? 'conflict' : 'published'
  } catch (error) {
    if (isFsErrorCode(error, 'EEXIST')) {
      await handle?.close().catch(() => undefined)
      return 'conflict'
    }
    if (handle && createdIdentity) {
      const state = await inspectFallbackPath(writePath, createdIdentity)
      if (process.platform === 'win32') {
        await handle.close().catch(() => undefined)
        if (
          state === 'same' &&
          (await inspectFallbackPath(writePath, createdIdentity)) === 'same'
        ) {
          await rm(writePath, { force: true }).catch(() => undefined)
        }
      } else {
        if (state === 'same') {
          await rm(writePath, { force: true }).catch(() => undefined)
        }
        await handle.close().catch(() => undefined)
      }
      if (state === 'replaced') {
        return 'conflict'
      }
      throw error
    }
    await handle?.close().catch(() => undefined)
    throw error
  }
}

async function publishTempExclusively(
  tmp: string,
  writePath: string,
  serialized: string,
  mode: number
): Promise<'published' | 'conflict'> {
  try {
    await link(tmp, writePath)
    return 'published'
  } catch (error) {
    if (isFsErrorCode(error, 'EEXIST')) {
      return 'conflict'
    }
    if (isFsErrorCode(error, 'ENOTSUP', 'EXDEV', 'EPERM', 'EACCES')) {
      return await writeExclusiveFallback(writePath, serialized, mode)
    }
    throw error
  }
}

export type PublishExistingFileWithHoldArgs = {
  configPath: string
  writePath: string
  tmp: string
  serialized: string
  mode: number
  expectedRaw: string
  assertCurrent: () => Promise<void>
  shouldContinue?: () => boolean
}

/**
 * Compare-and-swap existing-file publication with deterministic crash recovery:
 * move the live file to a PID-tagged `.orca-hold.*.held` path, verify the displaced bytes match
 * `expectedRaw`, then publish the staged file exclusively so competing external saves always win
 * and any process interruption leaves a recoverable generation restored on exit or next access.
 */
export async function publishExistingFileWithHoldAsync(
  args: PublishExistingFileWithHoldArgs
): Promise<boolean> {
  const {
    configPath,
    writePath,
    tmp,
    serialized,
    mode,
    expectedRaw,
    assertCurrent,
    shouldContinue
  } = args
  const held = `${writePath}${HELD_INFIX}${process.pid}.${randomUUID()}${HELD_SUFFIX}`
  let expectedLinkTarget: string | null = null
  for (let attempt = 1; ; attempt++) {
    await ensureHeldHooksJsonRecoveredAsync(configPath, writePath)
    await assertCurrent()
    expectedLinkTarget =
      configPath !== writePath ? await readlink(configPath).catch(() => null) : null
    if (shouldContinue && !shouldContinue()) {
      return false
    }
    try {
      await rename(writePath, held)
      break
    } catch (error) {
      if (isFsErrorCode(error, 'ENOENT')) {
        throw new ConcurrentFileEditError(configPath)
      }
      const retryable =
        process.platform === 'win32' &&
        attempt < WINDOWS_RENAME_ATTEMPTS &&
        isFsErrorCode(error, 'EPERM', 'EACCES', 'EBUSY')
      if (!retryable) {
        throw error
      }
      await delay(attempt * 50)
    }
  }

  let restoreOnFailure = true
  activeHeldPaths.add(held)
  const onProcessExit = (): void => {
    if (restoreOnFailure) {
      try {
        restoreHeldFileExclusivelySync(held, writePath)
      } catch {
        // Leave held file intact for deterministic recovery on next Orca access.
      }
    }
  }
  process.once('exit', onProcessExit)
  try {
    const heldRaw = await readFile(held, 'utf8')
    const linkChanged =
      expectedLinkTarget !== null &&
      (await readlink(configPath).catch(() => null)) !== expectedLinkTarget
    if (heldRaw !== expectedRaw || linkChanged) {
      restoreOnFailure = false
      await restoreHeldFileExclusively(held, writePath)
      throw new ConcurrentFileEditError(configPath)
    }
    if (shouldContinue && !shouldContinue()) {
      restoreOnFailure = false
      await restoreHeldFileExclusively(held, writePath)
      return false
    }
    const outcome = await publishTempExclusively(tmp, writePath, serialized, mode)
    if (outcome === 'conflict') {
      // External writer created a newer live file while the old generation was held.
      restoreOnFailure = false
      await rm(held, { force: true }).catch(() => undefined)
      throw new ConcurrentFileEditError(configPath)
    }
    restoreOnFailure = false
    await rm(held, { force: true }).catch(() => undefined)
    return true
  } catch (error) {
    if (restoreOnFailure) {
      await restoreHeldFileExclusively(held, writePath).catch(() => undefined)
    }
    throw error
  } finally {
    process.off('exit', onProcessExit)
    activeHeldPaths.delete(held)
  }
}
