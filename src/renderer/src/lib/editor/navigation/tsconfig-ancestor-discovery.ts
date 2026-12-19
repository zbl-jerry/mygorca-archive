import { createTimedLruCache } from './definition-candidate-ranking'
import { joinWorktreePath } from './import-candidate-paths'
import { ancestorDirsBelowRoot } from './tsconfig-config-dir'
import { MAX_TSCONFIG_BYTES, type TsconfigPathsConfig } from './tsconfig-paths-resolver'
import { selectOwningProjectsForFile } from './tsconfig-project-ownership'

export type TsconfigPathsProbe = (filePaths: string[]) => Promise<(boolean | null)[]>

export type LoadedTsconfigGraph = {
  config: TsconfigPathsConfig
  cacheable: boolean
}

type AncestorReadFile = (
  filePath: string
) => Promise<{ content: string; isBinary?: boolean } | null>

const CACHE_MAX_WORKTREES = 32
const CACHE_TTL_MS = 30_000

const ancestorCache = createTimedLruCache<TsconfigPathsConfig>(
  CACHE_MAX_WORKTREES * 4,
  CACHE_TTL_MS
)
const ancestorProbeCache = createTimedLruCache<readonly string[]>(
  CACHE_MAX_WORKTREES * 8,
  CACHE_TTL_MS
)

export function clearTsconfigAncestorCaches(): void {
  ancestorCache.clear()
  ancestorProbeCache.clear()
}

async function probeAncestorCandidates(args: {
  worktreePath: string
  readFile: AncestorReadFile
  cacheScopeKey: string
  candidates: readonly string[]
  pathsExist?: (filePaths: string[]) => Promise<boolean[]>
  probePathsExist?: TsconfigPathsProbe
  signal?: AbortSignal
}): Promise<readonly string[]> {
  const { worktreePath, readFile, cacheScopeKey, candidates, pathsExist, probePathsExist, signal } =
    args
  const probeKey = `${cacheScopeKey}\0${worktreePath}\0${candidates.join('\0')}`
  const cachedProbe = ancestorProbeCache.get(probeKey)
  if (cachedProbe !== undefined) {
    return cachedProbe
  }
  let indeterminate = false
  const existing: string[] = []
  if (probePathsExist) {
    try {
      const rows = await probePathsExist(
        candidates.map((rel) => joinWorktreePath(worktreePath, rel))
      )
      if (rows.length < candidates.length) {
        indeterminate = true
      }
      for (let i = 0; i < candidates.length; i += 1) {
        const entry = rows[i]
        if (entry === true) {
          existing.push(candidates[i])
        } else if (entry === null || entry === undefined) {
          indeterminate = true
        }
      }
    } catch {
      indeterminate = true
    }
  } else if (pathsExist) {
    try {
      const rows = await pathsExist(candidates.map((rel) => joinWorktreePath(worktreePath, rel)))
      if (rows.length < candidates.length) {
        indeterminate = true
      }
      for (let i = 0; i < candidates.length; i += 1) {
        if (rows[i] === true) {
          existing.push(candidates[i])
        }
      }
    } catch {
      indeterminate = true
    }
  } else {
    for (const rel of candidates) {
      if (signal?.aborted) {
        indeterminate = true
        break
      }
      try {
        const data = await readFile(joinWorktreePath(worktreePath, rel))
        if (data && !data.isBinary && data.content.length <= MAX_TSCONFIG_BYTES) {
          existing.push(rel)
        }
      } catch {
        indeterminate = true
      }
    }
  }
  if (!indeterminate && !signal?.aborted) {
    ancestorProbeCache.set(probeKey, existing)
  }
  return existing
}

/** Discovers the nearest unreferenced ancestor tsconfig/jsconfig graph owning `importerRelativePath`. */
export async function loadOwningAncestorConfig(args: {
  worktreePath: string
  readFile: AncestorReadFile
  cacheScopeKey: string
  rootConfig: TsconfigPathsConfig
  importerRelativePath: string
  pathsExist?: (filePaths: string[]) => Promise<boolean[]>
  probePathsExist?: TsconfigPathsProbe
  signal?: AbortSignal
  passive?: boolean
  loadGraph: (configPath: string) => Promise<LoadedTsconfigGraph | null>
}): Promise<TsconfigPathsConfig | null> {
  const {
    worktreePath,
    readFile,
    cacheScopeKey,
    rootConfig,
    importerRelativePath,
    pathsExist,
    probePathsExist,
    signal,
    passive,
    loadGraph
  } = args
  if (signal?.aborted) {
    return null
  }
  const rootProjects = rootConfig.projects ?? []
  if (passive && selectOwningProjectsForFile(rootProjects, importerRelativePath).length > 0) {
    return null
  }
  // Skip already-loaded config paths, not whole directories (a tooling config doesn't own the dir).
  const knownPaths = new Set(rootProjects.map((project) => project.configPath))
  const candidates: string[] = []
  for (const dir of ancestorDirsBelowRoot(importerRelativePath)) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const rel = `${dir}/${name}`
      if (!knownPaths.has(rel)) {
        candidates.push(rel)
      }
    }
  }
  if (candidates.length === 0) {
    return null
  }
  const existing = await probeAncestorCandidates({
    worktreePath,
    readFile,
    cacheScopeKey,
    candidates,
    pathsExist,
    probePathsExist,
    signal
  })
  let firstLoaded: TsconfigPathsConfig | null = null
  for (const candidate of existing) {
    if (signal?.aborted) {
      break
    }
    const key = `${cacheScopeKey}\0${worktreePath}\0${candidate}`
    let graph = ancestorCache.get(key)
    if (!graph) {
      const loaded = await loadGraph(candidate)
      if (!loaded) {
        continue
      }
      if (loaded.cacheable) {
        ancestorCache.set(key, loaded.config)
      }
      graph = loaded.config
    }
    firstLoaded ??= graph
    if (selectOwningProjectsForFile(graph.projects ?? [], importerRelativePath).length > 0) {
      return graph
    }
  }
  return firstLoaded
}
