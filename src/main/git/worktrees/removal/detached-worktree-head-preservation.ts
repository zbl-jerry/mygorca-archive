import { join } from 'node:path'
import { readGitAdminFile } from '../../../../shared/git/metadata/git-common-directory'
import type { RemoveWorktreeResult } from '../../../../shared/worktree/create-types'
import {
  differentCheckoutAtPathError,
  unconfirmedCheckoutAtPathError
} from '../../../../shared/worktree/removal/removal'
import { getRuntimePathBasename } from '../../../../shared/file-access/cross-platform-path'
import { sanitizeBranchSlug } from '../../../../shared/source-control/ai/naming/branch-name-from-work'
import { CHECKPOINT_REFS_PREFIX } from '../../../native-chat/checkpoints/git-checkpoint-env'
import { isFullGitObjectId } from '../../refs/resolution/commit-object-ref'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { resolveGitDir } from '../../source-control/resolve-git-dir'
import { resolveUniqueBranchName } from '../checkout/branch-rename'
import {
  type RemoveWorktreeOptions,
  gitExecOptions,
  normalizeLocalBranchRef
} from '../worktree-operation-options'

async function readCheckoutHead(
  worktreePath: string,
  options: RemoveWorktreeOptions
): Promise<string | null> {
  // An empty prefix proves Git did not discover a parent repo.
  const [prefix, head] = (
    await gitExecFileAsync(
      ['rev-parse', '--show-prefix', 'HEAD'],
      gitExecOptions(worktreePath, options)
    )
  ).stdout.split(/\r?\n/)
  return prefix === '' && head && isFullGitObjectId(head) ? head : null
}

export type DetachedHead = { head: string; preserved?: RemoveWorktreeResult }

/** Re-read in the delete slot: teardown can still commit on the detached HEAD. */
export async function prepareDetachedHead(
  repoPath: string,
  worktreePath: string,
  listed: RemoveWorktreeOptions['knownRemovedWorktree'],
  options: RemoveWorktreeOptions
): Promise<DetachedHead> {
  if (options.forceBranchDelete || !listed) {
    return { head: '' }
  }
  const gitDir = await resolveGitDir(worktreePath, options)
  const read = async (file: string) =>
    (await readGitAdminFile(join(gitDir, file), options.signal))?.trim()
  const head = listed.branch ? '' : await readCheckoutHead(worktreePath, options).catch(() => null)
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const orig = await read(`${dir}/orig-head`)
    if (orig === undefined) {
      continue
    }
    if (listed.branch) {
      // A checkout can return to its branch without removing a paused rebase's files.
      const current = await gitExecFileAsync(
        ['symbolic-ref', '-q', 'HEAD'],
        gitExecOptions(worktreePath, options)
      ).catch(() => null)
      if (current?.stdout.trim() !== `refs/heads/${normalizeLocalBranchRef(listed.branch)}`) {
        throw differentCheckoutAtPathError(worktreePath)
      }
    }
    if (!isFullGitObjectId(orig)) {
      throw unconfirmedCheckoutAtPathError(worktreePath)
    }
    const [onto, ref, stash] = await Promise.all(
      ['onto', 'head-name', 'autostash'].map((name) => read(`${dir}/${name}`))
    )
    if (stash !== undefined && !isFullGitObjectId(stash)) {
      throw unconfirmedCheckoutAtPathError(worktreePath)
    }
    const exec = gitExecOptions(repoPath, options)
    // Like rebase --quit, keep an autostash that would otherwise disappear with the Git directory.
    if (stash) {
      await gitExecFileAsync(
        ['stash', 'store', '-m', 'autostash', stash],
        gitExecOptions(worktreePath, options)
      )
    }
    const tip = ref?.startsWith('refs/heads/')
      ? await gitExecFileAsync(['rev-parse', '--verify', ref], exec).catch(() => null)
      : null
    const original =
      tip?.stdout.trim() === orig
        ? undefined
        : await preserveDetachedHead(repoPath, worktreePath, orig, options, true)
    if (listed.branch) {
      return { head: '' }
    }
    // The apply backend also logs a hand-resolved --continue as a pick.
    const copies =
      dir === 'rebase-merge' &&
      head &&
      onto &&
      isFullGitObjectId(onto) &&
      (await holdsOnlyRebaseCopies(worktreePath, options, head, onto).catch(() => false)) &&
      (await isHeadHeldByDurableRef(onto, exec, true))
    const latest = await readCheckoutHead(worktreePath, options)
    if (!latest || (await read(`${dir}/orig-head`)) !== orig) {
      throw differentCheckoutAtPathError(worktreePath)
    }
    if (copies && latest === head) {
      return { head: '', preserved: original }
    }
    const current = await preserveDetachedHead(repoPath, worktreePath, latest, options, true)
    if ((await readCheckoutHead(worktreePath, options)) !== latest) {
      throw differentCheckoutAtPathError(worktreePath)
    }
    return { head: latest, preserved: current.preservedBranch ? current : (original ?? current) }
  }
  return { head: head ?? listed.head }
}

async function holdsOnlyRebaseCopies(
  worktreePath: string,
  options: RemoveWorktreeOptions,
  head: string,
  onto: string
): Promise<boolean> {
  // Require a continuous chain back to onto. Keep the tip if history is missing or too long.
  const { stdout } = await gitExecFileAsync(
    [
      'reflog',
      'show',
      '--max-count=256',
      '--no-show-signature',
      '--format=%H%x09%P%x09%gs',
      'HEAD',
      '--'
    ],
    gitExecOptions(worktreePath, options)
  )
  let expected = head
  for (const line of stdout.split(/\r?\n/)) {
    if (expected === onto) {
      return true
    }
    const [commit, parent, action] = line.split('\t', 3)
    if (
      commit !== expected ||
      !parent ||
      !isFullGitObjectId(parent) ||
      !action ||
      !/^(?:rebase(?: \(orca [a-f0-9]{8}\))?|pull --rebase(?: [^:]*)?) \((?:pick|edit)\): /.test(
        action
      )
    ) {
      return false
    }
    expected = parent
  }
  return expected === onto
}

/** Teardown may commit on a detached HEAD: expect that HEAD only while it holds the listed commit. */
export async function includeCommitsSinceListing<T extends { head: string }>(
  repoPath: string,
  listed: T | null,
  head: string,
  options: RemoveWorktreeOptions
): Promise<T | null> {
  if (!listed || !head || head === listed.head) {
    return listed
  }
  try {
    await gitExecFileAsync(
      ['merge-base', '--is-ancestor', listed.head, head],
      gitExecOptions(repoPath, options)
    )
  } catch {
    // Reset or rewritten since the listing, or Git cannot tell: the removal still refuses.
    return listed
  }
  return { ...listed, head }
}

/** A detached checkout has no branch to keep, so park commits no ref holds on a new one. */
export async function preserveDetachedHead(
  repoPath: string,
  worktreePath: string,
  head: string,
  options: RemoveWorktreeOptions,
  beforeRemoval = false
): Promise<RemoveWorktreeResult> {
  const execOptions = gitExecOptions(repoPath, options)
  if (await isHeadHeldByDurableRef(head, execOptions, beforeRemoval)) {
    return { branchDeleted: false, branchDeleteOutcome: 'detached' }
  }
  const folder = sanitizeBranchSlug(getRuntimePathBasename(worktreePath)).slice(0, 40)
  const baseName = `detached-${folder.replace(/-+$/, '') || 'workspace'}-${head.slice(0, 7)}`
  const branchName = await resolveUniqueBranchName(
    [(args) => gitExecFileAsync(args, execOptions)],
    baseName,
    (leaf) => leaf,
    ''
  )
  if (!branchName) {
    if (beforeRemoval) {
      throw new Error(`Could not reserve a branch for paused rebase ${head}.`)
    }
    return unsavedDetachedHeadResult(head, `no free branch name starting with "${baseName}"`)
  }
  try {
    // The empty old value makes Git refuse to move a branch created since the name was picked.
    await gitExecFileAsync(['update-ref', `refs/heads/${branchName}`, head, ''], execOptions)
  } catch (error) {
    if (beforeRemoval) {
      throw error
    }
    return unsavedDetachedHeadResult(head, error)
  }
  console.warn(`[git] Preserved detached HEAD ${head} on "${branchName}"`)
  return {
    branchDeleted: false,
    branchDeleteOutcome: 'detached',
    preservedBranch: { branchName, head, reason: 'detached-commits' }
  }
}

// The checkout is already gone, so report the recovery instead of failing the delete.
function unsavedDetachedHeadResult(head: string, reason: unknown): RemoveWorktreeResult {
  console.warn(`[git] Failed to preserve detached HEAD ${head} of a removed worktree`, reason)
  return {
    branchDeleted: false,
    branchDeleteOutcome: 'detached',
    warning: `The workspace was deleted, but Orca couldn't keep its commits on a branch. Recover them with: git branch <name> ${head}`,
    unsavedDetachedHead: head
  }
}

async function isHeadHeldByDurableRef(
  head: string,
  execOptions: ReturnType<typeof gitExecOptions>,
  beforeRemoval: boolean
): Promise<boolean> {
  try {
    // Cheap check first: a walk over every ref costs seconds in repos with ~100k refs.
    const beyondDefault = await gitExecFileAsync(
      [
        'rev-list',
        '--ignore-missing',
        '--max-count=1',
        head,
        '--not',
        'refs/remotes/origin/HEAD',
        'HEAD'
      ],
      execOptions
    )
    if (!beyondDefault.stdout.trim()) {
      return true
    }
    // Every ref and other worktrees' HEADs count, except checkpoint refs: checkpoint commits
    // are children of HEAD, and their refs are swept with the deleted workspace's chats.
    const { stdout } = await gitExecFileAsync(
      [
        'rev-list',
        '--max-count=1',
        head,
        '--not',
        `--exclude=${CHECKPOINT_REFS_PREFIX}/*`,
        // Neither the paused HEAD nor a temporary autostash will keep the original commits.
        ...(beforeRemoval ? ['--single-worktree', '--exclude=refs/stash'] : []),
        '--all'
      ],
      execOptions
    )
    return !stdout.trim()
  } catch (error) {
    // One broken ref fails the walk; an extra branch beats losing the commits.
    console.warn(`[git] Could not check whether a ref holds detached HEAD ${head}`, error)
    return false
  }
}
