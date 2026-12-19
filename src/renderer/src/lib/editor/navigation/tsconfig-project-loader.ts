import { createTimedLruCache } from './definition-candidate-ranking'
import { joinWorktreePath } from './import-candidate-paths'
import { ancestorDirsBelowRoot, dirnameRel, resolveRelativeConfigPath } from './tsconfig-config-dir'
import {
  EMPTY_CONFIG,
  MAX_TSCONFIG_BYTES,
  mergeTsconfigConfigs,
  parseTsconfigPathsJson,
  type TsconfigPathsConfig
} from './tsconfig-paths-resolver'
import { mergeTsconfigOwnershipScope, type TsconfigProject } from './tsconfig-project-ownership'

export type TsconfigReadFile = (
  filePath: string
) => Promise<{ content: string; isBinary?: boolean } | null>

export type LoadWorktreeTsconfigOptions = {
  importerRelativePath?: string
  pathsExist?: (filePaths: string[]) => Promise<boolean[]>
}

const CACHE_MAX_WORKTREES = 32
const CACHE_TTL_MS = 30_000
const MAX_PROJECTS = 32
const MAX_EXTENDS_DEPTH = 4
const MAX_REFERENCE_DEPTH = 3

const configCache = createTimedLruCache<TsconfigPathsConfig>(CACHE_MAX_WORKTREES, CACHE_TTL_MS)
const ancestorCache = createTimedLruCache<TsconfigPathsConfig>(
  CACHE_MAX_WORKTREES * 4,
  CACHE_TTL_MS
)
const ancestorProbeCache = createTimedLruCache<string | null>(CACHE_MAX_WORKTREES * 8, CACHE_TTL_MS)
const inFlightLoads = new Map<string, Promise<TsconfigPathsConfig>>()

export function clearTsconfigPathsCache(): void {
  configCache.clear()
  ancestorCache.clear()
  ancestorProbeCache.clear()
  inFlightLoads.clear()
}

function mergeProjectsUnique(
  first: readonly TsconfigProject[] | undefined,
  second: readonly TsconfigProject[] | undefined
): TsconfigProject[] {
  const seen = new Set<string>()
  const merged: TsconfigProject[] = []
  for (const project of [...(first ?? []), ...(second ?? [])]) {
    if (!seen.has(project.configPath)) {
      seen.add(project.configPath)
      merged.push(project)
    }
  }
  return merged
}

async function resolveProjectWithExtends(
  worktreePath: string,
  readFile: TsconfigReadFile,
  configPath: string,
  templateConfigDir: string,
  depth: number,
  visited: Set<string>,
  rawText?: string
): Promise<{ project: TsconfigProject; referencePaths: string[] } | null> {
  if (depth > MAX_EXTENDS_DEPTH || visited.has(configPath)) {
    return null
  }
  visited.add(configPath)
  const fileData =
    rawText !== undefined
      ? { content: rawText }
      : await readFile(joinWorktreePath(worktreePath, configPath)).catch(() => null)
  if (!fileData || fileData.isBinary || fileData.content.length > MAX_TSCONFIG_BYTES) {
    return null
  }
  const configDir = dirnameRel(configPath)
  const isJsConfig = configPath.endsWith('/jsconfig.json') || configPath === 'jsconfig.json'
  const parsed = parseTsconfigPathsJson(fileData.content, configDir, templateConfigDir, isJsConfig)
  const resolvedRefs = parsed.referencePaths
    .map((p) => resolveRelativeConfigPath(configDir, p, '/tsconfig.json'))
    .filter((p): p is string => p !== null)
  let config = parsed.config
  let scope = parsed.scope
  // TypeScript 5.0+ array `extends` gives later entries precedence over earlier ones.
  for (const ext of parsed.extendsPaths.toReversed()) {
    const extPath = resolveRelativeConfigPath(configDir, ext, '.json')
    if (!extPath) {
      continue
    }
    const parent = await resolveProjectWithExtends(
      worktreePath,
      readFile,
      extPath,
      templateConfigDir,
      depth + 1,
      visited
    )
    if (parent) {
      config = mergeTsconfigConfigs(config, [parent.project])
      scope = mergeTsconfigOwnershipScope(scope, parent.project.scope)
    }
  }
  const project: TsconfigProject = {
    configPath,
    configDir,
    baseUrl: config.baseUrl,
    hasExplicitBaseUrl: Boolean(config.hasExplicitBaseUrl),
    rules: config.rules,
    scope
  }
  return { project, referencePaths: resolvedRefs }
}

async function loadTsconfigGraphFromEntry(
  worktreePath: string,
  readFile: TsconfigReadFile,
  entryPath: string,
  rawText?: string
): Promise<TsconfigPathsConfig | null> {
  const projects: TsconfigProject[] = []
  const visitedRefs = new Set<string>()
  const visit = async (configPath: string, depth: number, initialText?: string): Promise<void> => {
    if (
      depth > MAX_REFERENCE_DEPTH ||
      projects.length >= MAX_PROJECTS ||
      visitedRefs.has(configPath)
    ) {
      return
    }
    visitedRefs.add(configPath)
    const loaded = await resolveProjectWithExtends(
      worktreePath,
      readFile,
      configPath,
      dirnameRel(configPath),
      0,
      new Set<string>(),
      initialText
    )
    if (!loaded) {
      return
    }
    projects.push(loaded.project)
    for (const refPath of loaded.referencePaths) {
      if (projects.length >= MAX_PROJECTS) {
        break
      }
      await visit(refPath, depth + 1)
    }
  }
  await visit(entryPath, 0, rawText)
  if (projects.length === 0) {
    return null
  }
  const [root, ...rest] = projects
  return { ...mergeTsconfigConfigs(root, rest), projects }
}

async function probeAncestorConfig(
  worktreePath: string,
  readFile: TsconfigReadFile,
  cacheScopeKey: string,
  candidates: readonly string[],
  pathsExist?: (filePaths: string[]) => Promise<boolean[]>
): Promise<string | null> {
  const probeKey = `${cacheScopeKey}\0${worktreePath}\0${candidates.join('\0')}`
  const cachedProbe = ancestorProbeCache.get(probeKey)
  if (cachedProbe !== undefined) {
    return cachedProbe
  }
  let sawError = false
  let chosen: string | null = null
  if (pathsExist) {
    try {
      const exists = await pathsExist(candidates.map((rel) => joinWorktreePath(worktreePath, rel)))
      const idx = exists.findIndex(Boolean)
      chosen = idx === -1 ? null : candidates[idx]
    } catch {
      sawError = true
    }
  } else {
    for (const rel of candidates) {
      try {
        const data = await readFile(joinWorktreePath(worktreePath, rel))
        if (data && !data.isBinary && data.content.length <= MAX_TSCONFIG_BYTES) {
          chosen = rel
          break
        }
      } catch {
        sawError = true
      }
    }
  }
  if (!sawError) {
    ancestorProbeCache.set(probeKey, chosen)
  }
  return chosen
}

async function loadNearestAncestorConfig(
  worktreePath: string,
  readFile: TsconfigReadFile,
  cacheScopeKey: string,
  rootConfig: TsconfigPathsConfig,
  options: LoadWorktreeTsconfigOptions
): Promise<TsconfigPathsConfig | null> {
  if (!options.importerRelativePath) {
    return null
  }
  const knownDirs = new Set((rootConfig.projects ?? []).map((p) => p.configDir))
  const dirs = ancestorDirsBelowRoot(options.importerRelativePath)
  if (dirs.length === 0 || knownDirs.has(dirs[0])) {
    return null
  }
  const candidates: string[] = []
  for (const dir of dirs) {
    if (knownDirs.has(dir)) {
      break
    }
    candidates.push(`${dir}/tsconfig.json`, `${dir}/jsconfig.json`)
  }
  const chosen = await probeAncestorConfig(
    worktreePath,
    readFile,
    cacheScopeKey,
    candidates,
    options.pathsExist
  )
  if (!chosen) {
    return null
  }
  const key = `${cacheScopeKey}\0${worktreePath}\0${chosen}`
  const cached = ancestorCache.get(key)
  if (cached) {
    return cached
  }
  const graph = await loadTsconfigGraphFromEntry(worktreePath, readFile, chosen)
  if (graph) {
    ancestorCache.set(key, graph)
  }
  return graph
}

async function loadTsconfigUncached(
  worktreePath: string,
  readFile: TsconfigReadFile
): Promise<{ config: TsconfigPathsConfig; cacheable: boolean }> {
  let sawTransportError = false
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    let fileData: { content: string; isBinary?: boolean } | null = null
    try {
      fileData = await readFile(joinWorktreePath(worktreePath, name))
    } catch {
      sawTransportError = true
      continue
    }
    if (!fileData || fileData.isBinary || fileData.content.length > MAX_TSCONFIG_BYTES) {
      continue
    }
    const graph = await loadTsconfigGraphFromEntry(worktreePath, readFile, name, fileData.content)
    if (graph) {
      return { config: graph, cacheable: true }
    }
  }
  return { config: EMPTY_CONFIG, cacheable: !sawTransportError }
}

/** Loads & caches `tsconfig.json` / `jsconfig.json` paths (with extends, references, and ancestor discovery). */
export async function loadWorktreeTsconfigPaths(
  worktreePath: string,
  readFile: TsconfigReadFile,
  cacheScopeKey = 'local',
  options?: LoadWorktreeTsconfigOptions
): Promise<TsconfigPathsConfig> {
  const key = `${cacheScopeKey}\0${worktreePath}`
  let rootConfig = configCache.get(key)
  if (!rootConfig) {
    let flight = inFlightLoads.get(key)
    if (!flight) {
      flight = loadTsconfigUncached(worktreePath, readFile)
        .then(({ config, cacheable }) => {
          if (cacheable) {
            configCache.set(key, config)
          }
          return config
        })
        .finally(() => inFlightLoads.delete(key))
      inFlightLoads.set(key, flight)
    }
    rootConfig = await flight
  }
  if (!options?.importerRelativePath) {
    return rootConfig
  }
  const ancestor = await loadNearestAncestorConfig(
    worktreePath,
    readFile,
    cacheScopeKey,
    rootConfig,
    options
  )
  if (!ancestor) {
    return rootConfig
  }
  const projects = mergeProjectsUnique(ancestor.projects, rootConfig.projects)
  return { ...mergeTsconfigConfigs(ancestor, [rootConfig]), projects }
}
