import { normalizePosixUnderRoot } from './import-candidate-paths'

const CONFIG_DIR_TEMPLATE = '${configDir}'

/** Expands a leading TypeScript 5.5 `${configDir}` template like tsc (template -> `./`); null when absent. */
function expandConfigDirPrefix(path: string, configDirRel: string): string | null {
  return path.startsWith(CONFIG_DIR_TEMPLATE)
    ? joinBaseAndTarget(configDirRel, `./${path.slice(CONFIG_DIR_TEMPLATE.length)}`)
    : null
}

export function joinBaseAndTarget(baseUrl: string, target: string): string {
  return baseUrl ? `${baseUrl}/${target}` : target
}

/** Resolves `compilerOptions.baseUrl` to a worktree-relative dir; null when it escapes the worktree. */
export function resolveTsconfigBaseUrl(
  rawBaseUrl: string,
  configDirRel: string,
  templateConfigDirRel: string
): string | null {
  return normalizePosixUnderRoot(
    expandConfigDirPrefix(rawBaseUrl, templateConfigDirRel) ??
      joinBaseAndTarget(configDirRel, rawBaseUrl),
    { allowRoot: true }
  )
}

/** Resolves a `paths` target like tsc: `${configDir}` expands before the `*` capture is filled in, never inside it. */
export function resolveTsconfigRuleTarget(
  ruleBase: string,
  ruleConfigDir: string,
  target: string,
  capture?: string
): string | null {
  // Functional replacer prevents `$&` / `$$` expansion in Remix/SvelteKit `$id` routes.
  const fill = (path: string): string =>
    capture === undefined ? path : path.replace('*', () => capture)
  const expanded = expandConfigDirPrefix(target, ruleConfigDir)
  return normalizePosixUnderRoot(
    expanded === null ? joinBaseAndTarget(ruleBase, fill(target)) : fill(expanded)
  )
}

export function dirnameRel(relPath: string): string {
  return relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : ''
}

export function resolveRelativeConfigPath(
  baseDir: string,
  rawPath: string,
  suffix: string
): string | null {
  const clean = rawPath.trim().replace(/\\/g, '/')
  if (!clean || clean.includes('\0') || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) {
    return null
  }
  const withExt = clean.endsWith('.json') ? clean : `${clean.replace(/\/+$/, '')}${suffix}`
  return normalizePosixUnderRoot(joinBaseAndTarget(baseDir, withExt))
}

export function ancestorDirsBelowRoot(importerRelativePath: string, maxDepth = 16): string[] {
  const normalized = normalizePosixUnderRoot(importerRelativePath)
  if (!normalized) {
    return []
  }
  const dirs: string[] = []
  let dir = dirnameRel(normalized)
  while (dir && dirs.length < maxDepth) {
    dirs.push(dir)
    dir = dirnameRel(dir)
  }
  return dirs
}

export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()))
  return results
}

export function mergeUniqueByPath<T extends { configPath: string }>(
  first: readonly T[] | undefined,
  second: readonly T[] | undefined
): T[] {
  const seen = new Set<string>()
  const merged: T[] = []
  for (const item of [...(first ?? []), ...(second ?? [])]) {
    if (!seen.has(item.configPath)) {
      seen.add(item.configPath)
      merged.push(item)
    }
  }
  return merged
}
