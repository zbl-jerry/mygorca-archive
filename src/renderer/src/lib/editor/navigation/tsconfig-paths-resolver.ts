import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { buildEcmascriptCandidatesForBase, normalizePosixUnderRoot } from './import-candidate-paths'
import {
  joinBaseAndTarget,
  resolveTsconfigBaseUrl,
  resolveTsconfigRuleTarget
} from './tsconfig-config-dir'
import {
  parseTsconfigOwnershipScope,
  selectOwningProjectsForFile,
  type TsconfigProject,
  type TsconfigProjectScope
} from './tsconfig-project-ownership'

export {
  clearTsconfigPathsCache,
  loadWorktreeTsconfigPaths,
  type LoadWorktreeTsconfigOptions,
  type TsconfigPathsProbe
} from './tsconfig-project-loader'

export type TsconfigPathRule = {
  prefix: string
  suffix: string
  hasWildcard: boolean
  targets: readonly string[]
  /** Worktree-relative base dir against which `targets` are resolved (supports merged refs/extends). */
  baseUrl: string
  /** Worktree-relative directory that TypeScript 5.5 `${configDir}` expands to for this rule. */
  configDir: string
}

export type TsconfigPathsConfig = {
  baseUrl: string
  hasExplicitBaseUrl?: boolean
  hasExplicitPaths?: boolean
  incomplete?: boolean
  rules: readonly TsconfigPathRule[]
  projects?: readonly TsconfigProject[]
}

export type ParsedTsconfig = {
  config: TsconfigPathsConfig
  extendsPaths: readonly string[]
  referencePaths: readonly string[]
  scope: TsconfigProjectScope
  invalid?: boolean
}

const EMPTY_SCOPE: TsconfigProjectScope = {
  files: [],
  hasExplicitFiles: false,
  include: [],
  hasExplicitInclude: false,
  exclude: [],
  hasExplicitExclude: false,
  isJsConfig: false
}
export const EMPTY_CONFIG: TsconfigPathsConfig = { baseUrl: '', rules: [] }
export const MAX_TSCONFIG_BYTES = 256 * 1024
const MAX_REFERENCE_CONFIGS = 32
const MAX_RULES = 128
const MAX_ALIAS_CANDIDATES = 64

/** Parses `compilerOptions.baseUrl`, `compilerOptions.paths`, and ownership metadata from JSONC. */
export function parseTsconfigPathsJson(
  jsonText: string,
  configDirRel = '',
  templateConfigDirRel = configDirRel,
  isJsConfig = false
): ParsedTsconfig {
  const errors: ParseError[] = []
  const raw: unknown = parseJsonc(jsonText, errors, { allowTrailingComma: true })
  if (errors.length > 0 || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      config: EMPTY_CONFIG,
      extendsPaths: [],
      referencePaths: [],
      scope: EMPTY_SCOPE,
      invalid: true
    }
  }
  const scope = parseTsconfigOwnershipScope(raw, configDirRel, templateConfigDirRel, isJsConfig)
  const rawExtends: unknown = Reflect.get(raw, 'extends')
  const extendsItems = Array.isArray(rawExtends)
    ? rawExtends
    : typeof rawExtends === 'string'
      ? [rawExtends]
      : []
  const extendsPaths = extendsItems
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.replace(/\\/g, '/'))
    .filter((slashed) => slashed.startsWith('./') || slashed.startsWith('../'))
  const rawRefs: unknown = Reflect.get(raw, 'references')
  const referencePaths = Array.isArray(rawRefs)
    ? rawRefs
        .map((ref) => (typeof ref === 'object' && ref !== null ? Reflect.get(ref, 'path') : null))
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .slice(0, MAX_REFERENCE_CONFIGS)
        .map((rawPath) => {
          const clean = rawPath.trim().replace(/\\/g, '/')
          return clean.endsWith('.json') ? clean : `${clean.replace(/\/+$/, '')}/tsconfig.json`
        })
    : []
  const compilerOptions: unknown = Reflect.get(raw, 'compilerOptions')
  if (typeof compilerOptions !== 'object' || compilerOptions === null) {
    return { config: EMPTY_CONFIG, extendsPaths, referencePaths, scope }
  }
  const rawBaseUrl = Reflect.get(compilerOptions, 'baseUrl')
  const hasExplicitBaseUrl = typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
  let baseUrl = configDirRel
  if (hasExplicitBaseUrl) {
    const normalized = resolveTsconfigBaseUrl(rawBaseUrl, configDirRel, templateConfigDirRel)
    if (normalized === null) {
      return { config: EMPTY_CONFIG, extendsPaths, referencePaths, scope }
    }
    baseUrl = normalized
  }
  const rawPaths: unknown = Reflect.get(compilerOptions, 'paths')
  const hasExplicitPaths =
    typeof rawPaths === 'object' && rawPaths !== null && !Array.isArray(rawPaths)
  const rules: TsconfigPathRule[] = []
  if (typeof rawPaths === 'object' && rawPaths !== null) {
    for (const [pattern, targetList] of Object.entries(rawPaths)) {
      if (rules.length >= MAX_RULES || !Array.isArray(targetList)) {
        continue
      }
      const targets = targetList
        .filter((item): item is string => typeof item === 'string')
        .slice(0, 8)
      if (targets.length === 0) {
        continue
      }
      const starIdx = pattern.indexOf('*')
      if (starIdx !== -1 && pattern.includes('*', starIdx + 1)) {
        continue
      }
      rules.push({
        prefix: starIdx === -1 ? pattern : pattern.slice(0, starIdx),
        suffix: starIdx === -1 ? '' : pattern.slice(starIdx + 1),
        hasWildcard: starIdx !== -1,
        targets,
        baseUrl,
        configDir: templateConfigDirRel
      })
    }
  }
  sortTsconfigRules(rules)
  return {
    config: { baseUrl, hasExplicitBaseUrl, hasExplicitPaths, rules },
    extendsPaths,
    referencePaths,
    scope
  }
}

function sortTsconfigRules(rules: TsconfigPathRule[]): void {
  // TypeScript matches longest literal prefix first, with exact matches before wildcards.
  rules.sort((a, b) =>
    a.hasWildcard !== b.hasWildcard ? (a.hasWildcard ? 1 : -1) : b.prefix.length - a.prefix.length
  )
}

/** Applies TypeScript `extends` semantics: a child `paths` object replaces the parent's in full. */
export function mergeExtendedTsconfig(
  child: TsconfigPathsConfig,
  parent: TsconfigPathsConfig
): TsconfigPathsConfig {
  const hasExplicitBaseUrl = Boolean(child.hasExplicitBaseUrl || parent.hasExplicitBaseUrl)
  const baseUrl = child.hasExplicitBaseUrl
    ? child.baseUrl
    : parent.hasExplicitBaseUrl
      ? parent.baseUrl
      : child.baseUrl
  const hasExplicitPaths = Boolean(child.hasExplicitPaths || parent.hasExplicitPaths)
  const rawRules = child.hasExplicitPaths ? child.rules : parent.rules
  const rules = hasExplicitBaseUrl
    ? rawRules.map((rule) => (rule.baseUrl === baseUrl ? rule : { ...rule, baseUrl }))
    : rawRules
  return { baseUrl, hasExplicitBaseUrl, hasExplicitPaths, rules }
}

export function mergeTsconfigConfigs(
  primary: TsconfigPathsConfig,
  secondary: readonly TsconfigPathsConfig[]
): TsconfigPathsConfig {
  const mergedRules: TsconfigPathRule[] = [...primary.rules]
  const ruleKey = (rule: TsconfigPathRule): string =>
    `${rule.prefix}*${rule.suffix}:${rule.hasWildcard}`
  const seenPattern = new Set(primary.rules.map(ruleKey))
  let { baseUrl, hasExplicitBaseUrl } = primary

  for (const extra of secondary) {
    if (!hasExplicitBaseUrl && extra.hasExplicitBaseUrl) {
      baseUrl = extra.baseUrl
      hasExplicitBaseUrl = true
    }
    for (const rule of extra.rules) {
      if (mergedRules.length >= MAX_RULES) {
        break
      }
      const key = ruleKey(rule)
      if (!seenPattern.has(key)) {
        seenPattern.add(key)
        mergedRules.push(rule)
      }
    }
  }
  sortTsconfigRules(mergedRules)
  return { baseUrl, hasExplicitBaseUrl, rules: mergedRules }
}

function collectAliasBases(
  specifier: string,
  rules: readonly TsconfigPathRule[],
  baseUrl: string
): { matchedRule: boolean; bases: string[] } {
  const bases: string[] = []
  const seenBase = new Set<string>()
  const addBase = (candidate: string | null): void => {
    if (candidate && !seenBase.has(candidate)) {
      seenBase.add(candidate)
      bases.push(candidate)
    }
  }
  let matchedRule = false
  for (const rule of rules) {
    const ruleBase = rule.baseUrl ?? baseUrl
    if (
      !rule.hasWildcard ||
      specifier.length < rule.prefix.length + rule.suffix.length ||
      !specifier.startsWith(rule.prefix) ||
      !specifier.endsWith(rule.suffix)
    ) {
      if (!rule.hasWildcard && specifier === rule.prefix) {
        matchedRule = true
        for (const target of rule.targets) {
          addBase(resolveTsconfigRuleTarget(ruleBase, rule.configDir, target))
        }
      }
      continue
    }
    matchedRule = true
    const matched = specifier.slice(
      rule.prefix.length,
      rule.suffix.length > 0 ? specifier.length - rule.suffix.length : specifier.length
    )
    for (const target of rule.targets) {
      addBase(resolveTsconfigRuleTarget(ruleBase, rule.configDir, target, matched))
    }
  }
  return { matchedRule, bases }
}

function expandAliasBases(bases: readonly string[]): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const base of bases) {
    for (const candidate of buildEcmascriptCandidatesForBase(base)) {
      if (!seen.has(candidate)) {
        seen.add(candidate)
        candidates.push(candidate)
        if (candidates.length >= MAX_ALIAS_CANDIDATES) {
          return candidates
        }
      }
    }
  }
  return candidates
}

/** Resolves a non-relative specifier against owning project `paths` (or merged worktree rules). */
export function buildTsconfigAliasCandidates(
  specifier: string,
  config: TsconfigPathsConfig,
  importerRelativePath?: string
): string[] {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.includes('\0')
  ) {
    return []
  }
  const owningProjects =
    importerRelativePath && config.projects && config.projects.length > 0
      ? selectOwningProjectsForFile(config.projects, importerRelativePath)
      : []
  for (const project of owningProjects) {
    const match = collectAliasBases(specifier, project.rules, project.baseUrl)
    if (match.matchedRule) {
      return expandAliasBases(match.bases)
    }
  }
  const allowMergedFallback = !config.incomplete || !importerRelativePath
  if (allowMergedFallback) {
    const mergedMatch = collectAliasBases(specifier, config.rules, config.baseUrl)
    if (mergedMatch.matchedRule) {
      return expandAliasBases(mergedMatch.bases)
    }
  }
  for (const project of owningProjects) {
    if (project.hasExplicitBaseUrl) {
      const base = normalizePosixUnderRoot(joinBaseAndTarget(project.baseUrl, specifier))
      if (base) {
        return expandAliasBases([base])
      }
    }
  }
  if (allowMergedFallback && config.hasExplicitBaseUrl) {
    const base = normalizePosixUnderRoot(joinBaseAndTarget(config.baseUrl, specifier))
    if (base) {
      return expandAliasBases([base])
    }
  }
  return []
}
