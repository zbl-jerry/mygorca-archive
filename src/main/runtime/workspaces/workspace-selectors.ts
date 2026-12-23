import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import { type ResolvedWorktree, runtimePathsEqual } from './catalog/runtime-worktree-path-identity'
import {
  getRepoExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  runtimeRepoSelectorHostId,
  runtimeRepoSelectorText,
  type RuntimeRepoSelector
} from './catalog/runtime-repo-selector'
import type { Repo } from '../../../shared/repository/repo-types'
import type { RuntimeStore } from '../construction/runtime-store-contract'
import type { RuntimeWorkspaceCatalog } from './catalog/workspace-catalog'
import type { ScopedWorktreeReads } from './catalog/scoped-worktree-row-resolution'
import { resolveWorktreeMetaOwner } from '../../persistence/host-qualified-worktree-meta'
import { resolvedWorktreeForHost, resolvedWorktreeRow } from './catalog/resolved-worktree-row'
import {
  createRepoRowExecutionHostLookup,
  type RepoRowExecutionHostLookup
} from '../../../shared/execution-host/worktree-execution-host-resolution'
import { RuntimeProjectLaunchContext } from './startup/runtime-project-launch-context'
import { folderIdOfSelector } from '../../../shared/workspace/identity/workspace-scope'
import { storedNameMatcher } from '../../../shared/text/typed-name-normalization'
import { matchWorktreeCandidates as matchWorktreeCandidatesInStore } from './catalog/worktree-selector-matching'
import {
  filterVisibleOrcadFolderWorkspaces,
  filterVisibleOrcadWorktrees
} from './catalog/runtime-visible-catalog'
import {
  filterWorktreesByHost,
  folderCandidate,
  folderCatalogOf,
  matchFolderWorkspaceRows,
  resolveKeyedFolderWorkspace,
  selectSingleWorktreeCandidate,
  selectWorkspaceCandidate,
  type GitWorktreeSelectorOptions,
  type WorkspaceSelectorCandidate,
  type WorkspaceSelectorOptions
} from './catalog/workspace-selector-candidates'
export abstract class RuntimeWorkspaceSelectors extends RuntimeProjectLaunchContext {
  protected abstract hasFreshResolvedWorktreeCache(
    ...args: Parameters<RuntimeWorkspaceCatalog['hasFreshResolvedWorktreeCache']>
  ): ReturnType<RuntimeWorkspaceCatalog['hasFreshResolvedWorktreeCache']>

  protected abstract resolveExplicitWorktreeIdScoped(
    ...args: Parameters<RuntimeWorkspaceCatalog['resolveExplicitWorktreeIdScoped']>
  ): ReturnType<RuntimeWorkspaceCatalog['resolveExplicitWorktreeIdScoped']>

  protected abstract listResolvedWorktrees(
    ...args: Parameters<RuntimeWorkspaceCatalog['listResolvedWorktrees']>
  ): ReturnType<RuntimeWorkspaceCatalog['listResolvedWorktrees']>

  /** The repo-backed catalog only: project-group folder workspaces never match. Resolve a workspace with resolveWorkspaceSelector. */
  protected async resolveGitWorktreeSelector(
    selector: string,
    requiredHostId?: ExecutionHostId,
    /** One batch's owner-repo reads, shared by its lookups. */
    reads?: ScopedWorktreeReads,
    options?: GitWorktreeSelectorOptions
  ): Promise<ResolvedWorktree> {
    const filterVisible = (rows: ResolvedWorktree[]): ResolvedWorktree[] =>
      options?.excludeHiddenOrcadSources ? filterVisibleOrcadWorktrees(this.store, rows) : rows
    const explicitWorktreeId = this.getValidatedExplicitWorktreeIdSelector(selector)
    // Only id selectors name a repo; scoping other selectors would hide fleet-wide ambiguity.
    if (explicitWorktreeId && !this.hasFreshResolvedWorktreeCache()) {
      const scoped = await this.resolveExplicitWorktreeIdScoped(
        explicitWorktreeId,
        requiredHostId,
        reads
      )
      if (scoped && filterVisible([scoped]).length === 1) {
        return scoped
      }
    }
    const allWorktrees = await this.listResolvedWorktrees()
    if (selector.startsWith('id:')) {
      const worktreeId = explicitWorktreeId ?? selector.slice(3)
      const indexed = this.resolvedWorktrees.matchById(allWorktrees, worktreeId, requiredHostId)
      const visibleIndexed = indexed === null ? [] : filterVisible(indexed)
      if (visibleIndexed.length > 0) {
        return selectSingleWorktreeCandidate(visibleIndexed)
      }
    }
    return this.matchWorktreeSelector(
      selector,
      filterWorktreesByHost(filterVisible(allWorktrees), requiredHostId),
      explicitWorktreeId,
      requiredHostId,
      reads,
      options
    )
  }

  protected matchWorktreeSelector(
    selector: string,
    worktrees: ResolvedWorktree[],
    explicitWorktreeId = this.getValidatedExplicitWorktreeIdSelector(selector),
    requiredHostId?: ExecutionHostId,
    reads?: ScopedWorktreeReads,
    options?: GitWorktreeSelectorOptions
  ): ResolvedWorktree {
    const candidates = this.matchWorktreeCandidates(
      selector,
      worktrees,
      explicitWorktreeId,
      requiredHostId,
      reads
    )
    return selectSingleWorktreeCandidate(
      options?.excludeHiddenOrcadSources
        ? filterVisibleOrcadWorktrees(this.store, candidates)
        : candidates
    )
  }

  /** Every repo-backed row the selector names; duplicate registrations of one checkout count once. */
  protected matchWorktreeCandidates(
    selector: string,
    worktrees: ResolvedWorktree[],
    explicitWorktreeId = this.getValidatedExplicitWorktreeIdSelector(selector),
    requiredHostId?: ExecutionHostId,
    reads?: ScopedWorktreeReads
  ): ResolvedWorktree[] {
    return matchWorktreeCandidatesInStore(
      this.store,
      selector,
      worktrees,
      explicitWorktreeId,
      requiredHostId,
      reads
    )
  }

  /** The one runtime matcher for worktrees and folder workspaces (see WorkspaceSelectorOptions). */
  protected async resolveWorkspaceCandidate(
    selector: string,
    options: WorkspaceSelectorOptions = {}
  ): Promise<WorkspaceSelectorCandidate> {
    const folderId = folderIdOfSelector(selector)
    const { requiredHostId } = options
    const gitOptions = options.excludeHiddenOrcadSources
      ? { excludeHiddenOrcadSources: true }
      : undefined
    if (folderId === undefined && !options.matchFolders) {
      return {
        kind: 'worktree',
        worktree: await this.resolveGitWorktreeSelector(
          selector,
          requiredHostId,
          undefined,
          gitOptions
        )
      }
    }
    const rawCatalog = folderCatalogOf(this.store)
    const catalog = options.excludeHiddenOrcadSources
      ? {
          ...rawCatalog,
          folderWorkspaces: filterVisibleOrcadFolderWorkspaces(
            this.store,
            rawCatalog.folderWorkspaces
          )
        }
      : rawCatalog
    if (folderId !== undefined && options.anyFolderHost) {
      const row = catalog.folderWorkspaces.find((folder) => folder.id === folderId)
      return selectWorkspaceCandidate(selector, row ? [folderCandidate(catalog, row)] : [], catalog)
    }
    const keyed = resolveKeyedFolderWorkspace(catalog, selector, requiredHostId)
    if (keyed) {
      return { kind: 'folder', folder: keyed, hostId: keyed.executionHostId ?? null }
    }
    const onHost = (hostId: string | null | undefined) =>
      requiredHostId === undefined || hostId === requiredHostId
    const folders = (
      options.matchFolders ? matchFolderWorkspaceRows(selector, catalog.folderWorkspaces) : []
    )
      .map((folder) => folderCandidate(catalog, folder))
      .filter((candidate) => onHost(candidate.hostId))
    if (folders.length === 0) {
      return {
        kind: 'worktree',
        worktree: await this.resolveGitWorktreeSelector(
          selector,
          requiredHostId,
          undefined,
          gitOptions
        )
      }
    }
    const resolvedWorktrees = (await this.listResolvedWorktrees()).filter((row) =>
      onHost(row.hostId)
    )
    const worktrees = this.matchWorktreeCandidates(
      selector,
      options.excludeHiddenOrcadSources
        ? filterVisibleOrcadWorktrees(this.store, resolvedWorktrees)
        : resolvedWorktrees,
      undefined,
      requiredHostId
    )
    const candidate = selectWorkspaceCandidate(
      selector,
      [...worktrees.map((worktree) => ({ kind: 'worktree' as const, worktree })), ...folders],
      catalog
    )
    if (candidate.kind === 'folder' && candidate.hostId === null && !options.anyFolderHost) {
      // Like folder:<id>: a folder spanning hosts has no one place to open.
      throw new Error('selector_ambiguous')
    }
    return candidate
  }

  // Reuse the selector grammar when narrowing connection scope so matching cannot diverge.
  protected selectReposBySelector(selector: string): Repo[] {
    const repos = this.store?.getRepos() ?? []
    if (selector.startsWith('id:')) {
      return repos.filter((repo) => repo.id === selector.slice(3))
    }
    if (selector.startsWith('path:')) {
      return repos.filter((repo) => runtimePathsEqual(repo.path, selector.slice(5)))
    }
    if (selector.startsWith('name:')) {
      const matchesName = storedNameMatcher(selector.slice(5))
      return repos.filter((repo) => matchesName(repo.displayName))
    }
    const matchesName = storedNameMatcher(selector)
    return repos.filter(
      (repo) =>
        repo.id === selector ||
        runtimePathsEqual(repo.path, selector) ||
        matchesName(repo.displayName)
    )
  }

  protected async resolveRepoSelector(selector: RuntimeRepoSelector): Promise<Repo> {
    if (!this.store) {
      throw new Error('repo_not_found')
    }
    const matches = this.selectReposBySelector(runtimeRepoSelectorText(selector))
    const hostId = runtimeRepoSelectorHostId(selector)
    const candidates = hostId
      ? matches.filter((repo) => getRepoExecutionHostId(repo) === hostId)
      : matches

    if (candidates.length === 1) {
      return candidates[0]
    }
    if (candidates.length > 1) {
      throw new Error('selector_ambiguous')
    }
    throw new Error('repo_not_found')
  }

  requireStore(): RuntimeStore {
    if (!this.store) {
      throw new Error('runtime_unavailable')
    }
    return this.store
  }

  protected buildResolvedWorktreeFromId(
    worktreeId: string,
    knownRepos?: RepoRowExecutionHostLookup<Repo>
  ): ResolvedWorktree | null {
    const parsed = splitWorktreeIdForFilesystem(worktreeId)
    if (!parsed?.repoId || !parsed.worktreePath) {
      return null
    }
    // After the parse: floating and folder ids have no repo, and their polls must not index every repo.
    const repos = knownRepos ?? createRepoRowExecutionHostLookup(this.store?.getRepos() ?? [])
    const owner = this.store && resolveWorktreeMetaOwner(this.store, worktreeId, repos)
    if (!owner) {
      return null
    }
    return resolvedWorktreeRow(
      worktreeId,
      owner.hostId,
      repos.byHost(parsed.repoId, owner.hostId),
      this.store?.getWorktreeMeta(worktreeId)
    )
  }

  /** One known place's row from its own host's records: the repo registered there (keyed) and
   *  that host's metadata. Null when no repo is registered on that host. */
  protected buildResolvedWorktreeForHost(
    worktreeId: string,
    hostId: ExecutionHostId
  ): ResolvedWorktree | null {
    return this.store ? resolvedWorktreeForHost(this.store, worktreeId, hostId) : null
  }
}
