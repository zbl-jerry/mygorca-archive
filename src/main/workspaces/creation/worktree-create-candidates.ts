import { getGeneratedWorktreeCreateRetryCandidate } from '../../../shared/new-workspace/worktree-create-retry-policy'

export const WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS = 100

export function getWorktreeCreateCandidate(value: string, suffix: number): string {
  return suffix === 1 ? value : `${value}-${suffix}`
}

export function getGeneratedWorktreeCreateCandidate(
  value: string,
  suffix: number,
  exhaustedTiers = 0
): string {
  return getGeneratedWorktreeCreateRetryCandidate(value, suffix - 1, exhaustedTiers + 1)
}

export function getBranchNameOverrideCandidate(
  branchNameOverride: string | undefined,
  suffix: number
): string | undefined {
  return branchNameOverride ? getWorktreeCreateCandidate(branchNameOverride, suffix) : undefined
}

/** Splits a candidate into the folder pattern's {name} and {salt}; a generated name's retry is a new name with no salt. */
export function getWorktreeFolderNameParts(
  sanitizedName: string,
  candidate: string,
  generated: boolean
): { name: string; salt: string } {
  const salt = candidate.slice(sanitizedName.length)
  return !generated && candidate.startsWith(sanitizedName) && /^(-\d+)?$/.test(salt)
    ? { name: sanitizedName, salt }
    : { name: candidate, salt: '' }
}
