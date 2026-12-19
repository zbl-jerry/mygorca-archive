import { createTimedLruCache } from './definition-candidate-ranking'
import { joinWorktreePath } from './import-candidate-paths'
import {
  clearTsconfigAncestorCaches,
  loadOwningAncestorConfig,
  type LoadedTsconfigGraph,
  type TsconfigPathsProbe
} from './tsconfig-ancestor-discovery'
import {
  createLoadBudget,
  dirnameRel,
  mapBudgetedBatches,
  mergeUniqueByPath,
  resolveRelativeConfigPath,
  runWithReadSlot,
  setBoundedGeneration,
  type LoadBudget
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

type ResolvedProjectNode = {
  project: TsconfigProject
  hasExplicitPaths: boolean
  referencePaths: string[]
  truncated: boolean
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
const configCacheGenerations = new Map<string, number>()
const inFlightLoads = new Map<string, Promise<TsconfigPathsConfig>>()
let nextLoadGeneration = 0

export function clearTsconfigPathsCache(): void {
  configCache.clear()
  configCacheGenerations.clear()
  inFlightLoads.clear()
  clearTsconfigAncestorCaches()
}

function makeBudget(options?: LoadWorktreeTsconfigOptions): LoadBudget {
  return createLoadBudget(
    options?.passive ? MAX_CONFIG_READS_PASSIVE : MAX_CONFIG_READS_ACTIVE,
    options?.signal
  )
}

type GraphCtx = { worktreePath: string; readFile: TsconfigReadFile; budget: LoadBudget }

async function resolveProjectWithExtends(
  ctx: GraphCtx,
  configPath: string,
  templateConfigDir: string,
  depth: number,
  visited: Set<string>,
  rawText?: string
): Promise<ResolvedProjectNode | null> {
  if (depth > MAX_EXTENDS_DEPTH || visited.has(configPath)) {
    return null
  }
  if (ctx.budget.signal?.aborted) {
    ctx.budget.hadReadError = true
    return null
  }
  visited.add(configPath)
  const fileData =
    rawText !== undefined
      ? { content: rawText }
      : await runWithReadSlot(ctx.budget, MAX_READ_CONCURRENCY, () =>
          ctx.readFile(joinWorktreePath(ctx.worktreePath, configPath))
        ).then((res) => (res.ok ? res.value : null))
  if (!fileData || fileData.isBinary || fileData.content.length > MAX_TSCONFIG_BYTES) {
    return null
  }
  const configDir = dirnameRel(configPath)
  const isJsConfig = configPath.endsWith('/jsconfig.json') || configPath === 'jsconfig.json'
  const parsed = parseTsconfigPathsJson(fileData.content, configDir, templateConfigDir, isJsConfig)
  if (parsed.invalid) {
    return null
  }
  const resolvedRefs = parsed.referencePaths
    .map((p) => resolveRelativeConfigPath(configDir, p, '/tsconfig.json'))
    .filter((p): p is string => p !== null)
  // TypeScript 5.0+ array `extends` gives later entries precedence over earlier ones.
  const extPaths = parsed.extendsPaths
    .toReversed()
    .map((ext) => resolveRelativeConfigPath(configDir, ext, '.json'))
    .filter((p): p is string => p !== null)
  const parents = await mapBudgetedBatches(extPaths, MAX_READ_CONCURRENCY, ctx.budget, (ext) =>
    resolveProjectWithExtends(ctx, ext, templateConfigDir, depth + 1, new Set(visited))
  )
  let { config, scope } = parsed
  let truncated = Boolean(parsed.truncated)
  for (const parent of parents) {
    if (!parent) {
      continue
    }
    truncated ||= parent.truncated
    const { project } = parent
    config = mergeExtendedTsconfig(config, {
      ...project,
      hasExplicitPaths: parent.hasExplicitPaths
    })
    scope = mergeTsconfigOwnershipScope(scope, project.scope)
  }
  return {
    project: {
      configPath,
      configDir,
      baseUrl: config.baseUrl,
      hasExplicitBaseUrl: Boolean(config.hasExplicitBaseUrl),
      rules: config.rules,
      scope
    },
    hasExplicitPaths: Boolean(config.hasExplicitPaths),
    referencePaths: resolvedRefs,
    truncated
  }
}

async function loadTsconfigGraphFromEntry(
  ctx: GraphCtx,
  entryPath: string,
  rawText?: string
): Promise<LoadedTsconfigGraph> {
  const { budget } = ctx
  const projects: TsconfigProject[] = []
  const visitedRefs = new Set<string>([entryPath])
  let frontier: { configPath: string; initialText?: string }[] = [
    { configPath: entryPath, initialText: rawText }
  ]
  let truncated = false
  for (let depth = 0; depth <= MAX_REFERENCE_DEPTH && frontier.length > 0; depth += 1) {
    if (projects.length >= MAX_PROJECTS) {
      truncated = true
      break
    }
    const nextFrontier: { configPath: string }[] = []
    let offset = 0
    while (offset < frontier.length && projects.length < MAX_PROJECTS) {
      const noBudget = budget.readsRemaining <= 0 && frontier[offset].initialText === undefined
      if (budget.signal?.aborted || noBudget) {
        budget.hadReadError = true
        frontier = []
        break
      }
      const batch = frontier.slice(
        offset,
        offset + Math.min(MAX_READ_CONCURRENCY, MAX_PROJECTS - projects.length)
      )
      offset += batch.length
      const level = await Promise.all(
        batch.map((item) =>
          resolveProjectWithExtends(
            ctx,
            item.configPath,
            dirnameRel(item.configPath),
            0,
            new Set(),
            item.initialText
          )
        )
      )
      for (const loaded of level) {
        if (!loaded || projects.length >= MAX_PROJECTS) {
          continue
        }
        truncated ||= loaded.truncated
        projects.push(loaded.project)
        for (const refPath of loaded.referencePaths.filter((ref) => !visitedRefs.has(ref))) {
          if (depth < MAX_REFERENCE_DEPTH) {
            visitedRefs.add(refPath)
            nextFrontier.push({ configPath: refPath })
          } else {
            truncated = true
          }
        }
      }
    }
    if (frontier.length === 0) {
      break
    }
    truncated ||=
      offset < frontier.length || (projects.length >= MAX_PROJECTS && nextFrontier.length > 0)
    frontier = nextFrontier
  }
  const cacheable = !truncated && !budget.hadReadError && !budget.signal?.aborted
  if (projects.length === 0) {
    return { config: null, cacheable }
  }
  const [root, ...rest] = projects
  return { config: { ...mergeTsconfigConfigs(root, rest), projects }, cacheable }
}

async function loadTsconfigUncached(
  ctx: GraphCtx
): Promise<{ config: TsconfigPathsConfig; cacheable: boolean }> {
  let sawTransportError = false
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    if (ctx.budget.signal?.aborted) {
      return { config: EMPTY_CONFIG, cacheable: false }
    }
    const fileData = await ctx.readFile(joinWorktreePath(ctx.worktreePath, name)).catch(() => {
      sawTransportError = true
      return null
    })
    if (!fileData || fileData.isBinary || fileData.content.length > MAX_TSCONFIG_BYTES) {
      continue
    }
    const loaded = await loadTsconfigGraphFromEntry(ctx, name, fileData.content)
    if (loaded.config) {
      return { config: loaded.config, cacheable: loaded.cacheable && !sawTransportError }
    }
    sawTransportError ||= !loaded.cacheable
  }
  return { config: EMPTY_CONFIG, cacheable: !sawTransportError && !ctx.budget.signal?.aborted }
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
      const generation = ++nextLoadGeneration
      setBoundedGeneration(configCacheGenerations, key, generation, CACHE_MAX_WORKTREES * 4)
      const ctx: GraphCtx = { worktreePath, readFile, budget: makeBudget(options) }
      const run = loadTsconfigUncached(ctx).then(({ config, cacheable }) => {
        if (!cacheable) {
          return { ...config, incomplete: true }
        }
        if (configCacheGenerations.get(key) === generation) {
          configCache.set(key, config)
        }
        return config
      })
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
  const loadGraph = (configPath: string) =>
    loadTsconfigGraphFromEntry({ worktreePath, readFile, budget: makeBudget(options) }, configPath)
  const ancestor = await loadOwningAncestorConfig({
    ...options,
    worktreePath,
    readFile,
    cacheScopeKey,
    rootConfig,
    importerRelativePath: options.importerRelativePath,
    loadGraph
  })
  if (options?.signal?.aborted) {
    return EMPTY_CONFIG
  }
  const incomplete = Boolean(rootConfig.incomplete || ancestor.incomplete)
  if (!ancestor.config) {
    return incomplete ? { ...rootConfig, incomplete: true } : rootConfig
  }
  return {
    ...mergeTsconfigConfigs(ancestor.config, [rootConfig]),
    projects: mergeUniqueByPath(ancestor.config.projects, rootConfig.projects),
    ...(incomplete ? { incomplete: true } : {})
  }
}
