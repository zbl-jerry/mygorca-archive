import { createTimedLruCache } from './definition-candidate-ranking'
import { joinWorktreePath } from './import-candidate-paths'
import {
  clearTsconfigAncestorCaches,
  loadOwningAncestorConfig,
  type LoadedTsconfigGraph,
  type TsconfigPathsProbe
} from './tsconfig-ancestor-discovery'
import {
  dirnameRel,
  mapBounded,
  mergeUniqueByPath,
  resolveRelativeConfigPath
} from './tsconfig-config-dir'
import {
  EMPTY_CONFIG,
  MAX_TSCONFIG_BYTES,
  mergeExtendedTsconfig,
  mergeTsconfigConfigs,
  parseTsconfigPathsJson,
  type TsconfigPathsConfig
} from './tsconfig-paths-resolver'
import { mergeTsconfigOwnershipScope, type TsconfigProject } from './tsconfig-project-ownership'

export type { TsconfigPathsProbe }

export type TsconfigReadFile = (
  filePath: string
) => Promise<{ content: string; isBinary?: boolean } | null>

export type LoadWorktreeTsconfigOptions = {
  importerRelativePath?: string
  pathsExist?: (filePaths: string[]) => Promise<boolean[]>
  probePathsExist?: TsconfigPathsProbe
  signal?: AbortSignal
  passive?: boolean
}

type LoadBudget = {
  readsRemaining: number
  hadReadError: boolean
  signal?: AbortSignal
}

type ResolvedProjectNode = {
  project: TsconfigProject
  hasExplicitPaths: boolean
  referencePaths: string[]
}

const CACHE_MAX_WORKTREES = 32
const CACHE_TTL_MS = 30_000
const MAX_PROJECTS = 32
const MAX_EXTENDS_DEPTH = 4
const MAX_REFERENCE_DEPTH = 3
const MAX_CONFIG_READS_ACTIVE = 48
const MAX_CONFIG_READS_PASSIVE = 16
const MAX_READ_CONCURRENCY = 4

const configCache = createTimedLruCache<TsconfigPathsConfig>(CACHE_MAX_WORKTREES, CACHE_TTL_MS)
const inFlightLoads = new Map<string, Promise<TsconfigPathsConfig>>()

export function clearTsconfigPathsCache(): void {
  configCache.clear()
  inFlightLoads.clear()
  clearTsconfigAncestorCaches()
}

function createBudget(options?: LoadWorktreeTsconfigOptions): LoadBudget {
  return {
    readsRemaining: options?.passive ? MAX_CONFIG_READS_PASSIVE : MAX_CONFIG_READS_ACTIVE,
    hadReadError: false,
    signal: options?.signal
  }
}

async function resolveProjectWithExtends(
  worktreePath: string,
  readFile: TsconfigReadFile,
  configPath: string,
  templateConfigDir: string,
  depth: number,
  visited: Set<string>,
  budget: LoadBudget,
  rawText?: string
): Promise<ResolvedProjectNode | null> {
  if (depth > MAX_EXTENDS_DEPTH || visited.has(configPath)) {
    return null
  }
  if (budget.signal?.aborted) {
    budget.hadReadError = true
    return null
  }
  visited.add(configPath)
  let fileData: { content: string; isBinary?: boolean } | null = null
  if (rawText !== undefined) {
    fileData = { content: rawText }
  } else {
    if (budget.readsRemaining <= 0) {
      budget.hadReadError = true
      return null
    }
    budget.readsRemaining -= 1
    try {
      fileData = await readFile(joinWorktreePath(worktreePath, configPath))
    } catch {
      budget.hadReadError = true
      return null
    }
  }
  if (!fileData || fileData.isBinary || fileData.content.length > MAX_TSCONFIG_BYTES) {
    return null
  }
  const configDir = dirnameRel(configPath)
  const isJsConfig = configPath.endsWith('/jsconfig.json') || configPath === 'jsconfig.json'
  const parsed = parseTsconfigPathsJson(fileData.content, configDir, templateConfigDir, isJsConfig)
  const resolvedRefs = parsed.referencePaths
    .map((p) => resolveRelativeConfigPath(configDir, p, '/tsconfig.json'))
    .filter((p): p is string => p !== null)
  // TypeScript 5.0+ array `extends` gives later entries precedence over earlier ones.
  const extPaths = parsed.extendsPaths
    .toReversed()
    .map((ext) => resolveRelativeConfigPath(configDir, ext, '.json'))
    .filter((p): p is string => p !== null)
  const parents = await mapBounded(extPaths, MAX_READ_CONCURRENCY, (extPath) =>
    resolveProjectWithExtends(
      worktreePath,
      readFile,
      extPath,
      templateConfigDir,
      depth + 1,
      new Set(visited),
      budget
    )
  )
  let config = parsed.config
  let scope = parsed.scope
  for (const parent of parents) {
    if (parent) {
      config = mergeExtendedTsconfig(config, {
        baseUrl: parent.project.baseUrl,
        hasExplicitBaseUrl: parent.project.hasExplicitBaseUrl,
        hasExplicitPaths: parent.hasExplicitPaths,
        rules: parent.project.rules
      })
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
  return {
    project,
    hasExplicitPaths: Boolean(config.hasExplicitPaths),
    referencePaths: resolvedRefs
  }
}

async function loadTsconfigGraphFromEntry(
  worktreePath: string,
  readFile: TsconfigReadFile,
  entryPath: string,
  budget: LoadBudget,
  rawText?: string
): Promise<LoadedTsconfigGraph | null> {
  const projects: TsconfigProject[] = []
  const visitedRefs = new Set<string>([entryPath])
  let frontier: { configPath: string; initialText?: string }[] = [
    { configPath: entryPath, initialText: rawText }
  ]
  for (
    let depth = 0;
    depth <= MAX_REFERENCE_DEPTH && frontier.length > 0 && projects.length < MAX_PROJECTS;
    depth += 1
  ) {
    if (budget.signal?.aborted) {
      budget.hadReadError = true
      break
    }
    const level = await mapBounded(frontier, MAX_READ_CONCURRENCY, (item) =>
      resolveProjectWithExtends(
        worktreePath,
        readFile,
        item.configPath,
        dirnameRel(item.configPath),
        0,
        new Set<string>(),
        budget,
        item.initialText
      )
    )
    const nextFrontier: { configPath: string }[] = []
    for (const loaded of level) {
      if (!loaded || projects.length >= MAX_PROJECTS) {
        continue
      }
      projects.push(loaded.project)
      if (depth < MAX_REFERENCE_DEPTH) {
        for (const refPath of loaded.referencePaths) {
          if (!visitedRefs.has(refPath)) {
            visitedRefs.add(refPath)
            nextFrontier.push({ configPath: refPath })
          }
        }
      }
    }
    frontier = nextFrontier.slice(0, Math.max(0, MAX_PROJECTS - projects.length))
  }
  if (projects.length === 0) {
    return null
  }
  const [root, ...rest] = projects
  return {
    config: { ...mergeTsconfigConfigs(root, rest), projects },
    cacheable: !budget.hadReadError && !budget.signal?.aborted
  }
}

async function loadTsconfigUncached(
  worktreePath: string,
  readFile: TsconfigReadFile,
  budget: LoadBudget
): Promise<LoadedTsconfigGraph> {
  let sawTransportError = false
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    if (budget.signal?.aborted) {
      return { config: EMPTY_CONFIG, cacheable: false }
    }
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
    const loaded = await loadTsconfigGraphFromEntry(
      worktreePath,
      readFile,
      name,
      budget,
      fileData.content
    )
    if (loaded) {
      return { config: loaded.config, cacheable: loaded.cacheable && !sawTransportError }
    }
  }
  return { config: EMPTY_CONFIG, cacheable: !sawTransportError && !budget.signal?.aborted }
}

/** Loads & caches `tsconfig.json` / `jsconfig.json` paths (with extends, references, and ancestor discovery). */
export async function loadWorktreeTsconfigPaths(
  worktreePath: string,
  readFile: TsconfigReadFile,
  cacheScopeKey = 'local',
  options?: LoadWorktreeTsconfigOptions
): Promise<TsconfigPathsConfig> {
  if (options?.signal?.aborted) {
    return EMPTY_CONFIG
  }
  const key = `${cacheScopeKey}\0${worktreePath}`
  let rootConfig = configCache.get(key)
  if (!rootConfig) {
    const shareFlight = !options?.signal && !options?.passive
    let flight = inFlightLoads.get(key)
    if (!flight) {
      const run = loadTsconfigUncached(worktreePath, readFile, createBudget(options)).then(
        ({ config, cacheable }) => {
          if (cacheable) {
            configCache.set(key, config)
          }
          return config
        }
      )
      flight = shareFlight ? run.finally(() => inFlightLoads.delete(key)) : run
      if (shareFlight) {
        inFlightLoads.set(key, flight)
      }
    }
    rootConfig = await flight
    if (options?.signal?.aborted) {
      return EMPTY_CONFIG
    }
  }
  if (!options?.importerRelativePath) {
    return rootConfig
  }
  const ancestor = await loadOwningAncestorConfig({
    worktreePath,
    readFile,
    cacheScopeKey,
    rootConfig,
    importerRelativePath: options.importerRelativePath,
    pathsExist: options.pathsExist,
    probePathsExist: options.probePathsExist,
    signal: options.signal,
    passive: options.passive,
    loadGraph: (configPath) =>
      loadTsconfigGraphFromEntry(worktreePath, readFile, configPath, createBudget(options))
  })
  if (!ancestor) {
    return rootConfig
  }
  const projects = mergeUniqueByPath(ancestor.projects, rootConfig.projects)
  return { ...mergeTsconfigConfigs(ancestor, [rootConfig]), projects }
}
