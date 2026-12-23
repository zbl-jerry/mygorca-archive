import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getAppEnvironment,
  hasAppEnvironment,
  setAppEnvironment,
  type AppEnvironment
} from '../../../../shared/app-lifecycle/app-environment'
import {
  LOCAL_EXECUTION_HOST_ID,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import type { FolderWorkspace } from '../../../../shared/folder-workspaces/folder-workspace-types'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { SshTarget } from '../../../../shared/remote-runtime/ssh/ssh-types'
import {
  WorktreeSet,
  WorktreeShow
} from '../../../../shared/rpc-contract/workspaces/worktree-params'
import { FolderWorkspaceUpdate } from '../../../../shared/rpc-contract/workspaces/folder-workspace-params'
import {
  commitOrcadMigrationDestination,
  stageOrcadMigrationDestination
} from '../../../managed-server/migration/cutover/orcad-migration-cutover-coordinator'
import { fakeOrcadMigrationDestination } from '../../../managed-server/migration/cutover/testing/orcad-migration-destination-fake'
import { Store } from '../../../persistence/loading-store/store'
import { readWorktreeMetaForHost } from '../../../persistence/host-qualified-worktree-meta'
import {
  closeTestStores,
  createSqliteTestStore
} from '../../../persistence/persistence-test-harness'
import { fenceOrcadMigrationSource } from '../../../ssh/migration-source/orcad-migration-source-fence'
import { SshTargetOrcadClaims } from '../../../ssh/targets/ssh-target-orcad-claims'
import { RuntimeProjectGroupController } from '../../repositories/runtime-project-group-controller'
import { assertUniqueIdAndVisibleFolder } from '../../repositories/folder-workspace-unique-id-mutation'
import { FOLDER_WORKSPACE_METHODS } from '../../rpc/methods/workspaces/folder-workspace'
import { WORKTREE_SET_METHOD } from '../../rpc/methods/workspaces/worktree-set-method'
import { WORKTREE_SHOW_METHOD } from '../../rpc/methods/workspaces/worktree-show-method'
import { RuntimeWorkspaceMetadata } from '../workspace-metadata'
import { RuntimeWorkspaceSelectors } from '../workspace-selectors'
import { wslMoveCutoverFixture } from '../../../persistence/__fixtures__/wsl-mover/wsl-move-cutover-fixture'
import { seedWslMoveCutover } from '../../../persistence/__fixtures__/wsl-mover/wsl-move-journal-seeding'
import { loadWslMoveFence } from '../../../persistence/moving-wsl-projects/quiescence/wsl-move-scope-guard'
import {
  filterVisibleOrcadFolderWorkspaces,
  filterVisibleOrcadWorktrees,
  isHiddenOrcadFolderWorkspace,
  isHiddenOrcadFolderWorkspaceRow
} from './runtime-visible-catalog'
import type { ResolvedWorktree } from './runtime-worktree-path-identity'
import type {
  GitWorktreeSelectorOptions,
  WorkspaceSelectorOptions
} from './workspace-selector-candidates'

const SSH_TARGET: SshTarget = {
  id: 'ssh-prod',
  label: 'Production',
  host: 'prod.example.com',
  port: 22,
  username: 'deploy',
  generation: 2
}
const SSH_HOST = toSshExecutionHostId(SSH_TARGET.id)

const tempDirs: string[] = []
let savedEnv: AppEnvironment | null | undefined

afterEach(async () => {
  await closeTestStores()
  if (savedEnv !== undefined && savedEnv !== null) {
    const emptyDir = mkdtempSync(join(tmpdir(), 'orca-13620-reset-'))
    loadWslMoveFence(emptyDir)
    rmSync(emptyDir, { recursive: true, force: true })
    setAppEnvironment(savedEnv)
  }
  savedEnv = undefined
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function installTempUserData(userDataPath: string): void {
  savedEnv = hasAppEnvironment() ? getAppEnvironment() : null
  const base = savedEnv
  setAppEnvironment({
    getPath: (name) => (name === 'userData' ? userDataPath : (base?.getPath(name) ?? userDataPath)),
    getAppPath: () => base?.getAppPath() ?? userDataPath,
    getVersion: () => base?.getVersion() ?? '0.0.0',
    isPackaged: () => false,
    onWillQuit: () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
}

async function seedCommittedOrcadSource() {
  const userDataPath = mkdtempSync(join(tmpdir(), 'orca-13620-'))
  tempDirs.push(userDataPath)
  installTempUserData(userDataPath)
  const store = createSqliteTestStore(Store, { dataFile: join(userDataPath, 'orca-data.json') })
  store.addSshTarget(SSH_TARGET)
  const sshRepo: Repo = {
    id: 'repo-shared',
    path: '/srv/app',
    displayName: 'app',
    badgeColor: '#000000',
    addedAt: 0,
    connectionId: SSH_TARGET.id
  }
  store.addRepo(sshRepo)
  const group = store.createProjectGroup({
    name: 'Remote group',
    parentPath: '/srv',
    connectionId: SSH_TARGET.id,
    createdFrom: 'manual'
  })
  const hiddenFolder = store.createFolderWorkspace({
    projectGroupId: group.id,
    name: 'hidden-folder',
    folderPath: '/srv/folder-a'
  })
  const claims = new SshTargetOrcadClaims(store)
  const fenced = await fenceOrcadMigrationSource({
    userDataPath,
    store,
    claims,
    targetId: SSH_TARGET.id,
    destinationEnvironmentId: 'env-dest',
    destinationName: 'Dest server',
    terminalProof: { verdict: 'exited', provenPtyIds: [] }
  })
  if (fenced.outcome !== 'fenced') {
    throw new Error(`expected fenced outcome, got ${fenced.outcome}`)
  }
  const destination = fakeOrcadMigrationDestination()
  const context = { userDataPath, store, claims, destination }
  await stageOrcadMigrationDestination(context, fenced.cutover.migrationId)
  await commitOrcadMigrationDestination(context, fenced.cutover.migrationId)

  const localRepo: Repo = {
    id: 'repo-shared',
    path: '/local/app',
    displayName: 'app',
    badgeColor: '#000000',
    addedAt: 0
  }
  store.addRepo(localRepo)
  const localGroup = store.createProjectGroup({
    name: 'Local group',
    parentPath: '/local',
    createdFrom: 'manual'
  })
  const visibleFolder = store.createFolderWorkspace({
    projectGroupId: localGroup.id,
    name: 'visible-folder',
    folderPath: '/local/folder-a'
  })
  return { store, sshRepo, localRepo, hiddenFolder, visibleFolder }
}

function makeWorktree(
  repoId: string,
  wtPath: string,
  displayName: string,
  hostId: ExecutionHostId
): ResolvedWorktree {
  return {
    id: `${repoId}::${wtPath}`,
    repoId,
    path: wtPath,
    head: 'abc',
    branch: 'refs/heads/main',
    isBare: false,
    isMainWorktree: false,
    displayName,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId,
    parentWorktreeId: null,
    childWorktreeIds: [],
    lineage: null,
    git: {
      path: wtPath,
      head: 'abc',
      branch: 'refs/heads/main',
      isBare: false,
      isMainWorktree: false
    }
  }
}

type SelectorHarness = {
  resolveGitWorktreeSelector: (
    selector: string,
    requiredHostId?: string,
    reads?: undefined,
    options?: GitWorktreeSelectorOptions
  ) => Promise<ResolvedWorktree>
  resolveWorkspaceCandidate: (
    selector: string,
    options?: WorkspaceSelectorOptions
  ) => Promise<
    { kind: 'worktree'; worktree: ResolvedWorktree } | { kind: 'folder'; folder: FolderWorkspace }
  >
}

function makeSelectorHarness(
  store: Store,
  rows: ResolvedWorktree[],
  options: { scopedRow?: ResolvedWorktree | null; warmIndex?: boolean } = {}
): SelectorHarness {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests invoke only RuntimeWorkspaceSelectors' own prototype methods against a minimal store-backed harness.
  const proto = RuntimeWorkspaceSelectors.prototype as unknown as Record<string, unknown>
  const harness = {
    store,
    resolvedWorktrees: {
      matchById: (
        allRows: readonly ResolvedWorktree[],
        worktreeId: string,
        requiredHostId?: string
      ) =>
        options.warmIndex
          ? allRows.filter(
              (row) => row.id === worktreeId && (!requiredHostId || row.hostId === requiredHostId)
            )
          : null
    },
    hasFreshResolvedWorktreeCache: () => options.scopedRow === undefined,
    resolveExplicitWorktreeIdScoped: async () => options.scopedRow ?? null,
    listResolvedWorktrees: async () => rows,
    getValidatedExplicitWorktreeIdSelector: (selector: string) =>
      selector.startsWith('id:') ? selector.slice(3) : null,
    matchWorktreeCandidates: proto.matchWorktreeCandidates,
    matchWorktreeSelector: proto.matchWorktreeSelector,
    resolveGitWorktreeSelector: proto.resolveGitWorktreeSelector,
    resolveWorkspaceCandidate: proto.resolveWorkspaceCandidate
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: harness exposes the exact methods invoked by RuntimeWorkspaceSelectors' prototype methods above.
  return harness as unknown as SelectorHarness
}

describe('hidden retained orcad source exclusion (#13620)', () => {
  it('excludes retained orcad SSH worktrees for client selectors while keeping internal callers working', async () => {
    const { store, sshRepo } = await seedCommittedOrcadSource()
    const hiddenWt = makeWorktree(sshRepo.id, '/srv/app/scout', 'scout', SSH_HOST)
    store.setWorktreeMeta(hostWorktreeTarget({ id: hiddenWt.id, hostId: SSH_HOST }), {
      displayName: 'scout',
      workspaceStatus: 'in-review'
    })
    const harness = makeSelectorHarness(store, [hiddenWt], { scopedRow: hiddenWt })

    expect(filterVisibleOrcadWorktrees(store, [hiddenWt])).toEqual([])
    await expect(
      harness.resolveGitWorktreeSelector('name:scout', undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).rejects.toThrow('selector_not_found')
    await expect(
      harness.resolveGitWorktreeSelector(`id:${hiddenWt.id}`, undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).rejects.toThrow('selector_not_found')

    // Offline SSH metadata fallback must stay hidden too.
    const emptyHarness = makeSelectorHarness(store, [])
    await expect(
      emptyHarness.resolveGitWorktreeSelector(`id:${hiddenWt.id}`, undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).rejects.toThrow('selector_not_found')

    // Internal callers omitting excludeHiddenOrcadSources keep seeing the retained source row.
    await expect(harness.resolveGitWorktreeSelector('name:scout')).resolves.toBe(hiddenWt)
  })

  it('resolves a visible same-name and same-id twin instead of throwing selector_ambiguous', async () => {
    const { store, sshRepo, localRepo } = await seedCommittedOrcadSource()
    const hiddenWt = makeWorktree(sshRepo.id, '/shared/scout', 'scout', SSH_HOST)
    const visibleWt = makeWorktree(localRepo.id, '/shared/scout', 'scout', LOCAL_EXECUTION_HOST_ID)
    const harness = makeSelectorHarness(store, [hiddenWt, visibleWt], { scopedRow: hiddenWt })

    await expect(
      harness.resolveGitWorktreeSelector('name:scout', undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).resolves.toBe(visibleWt)
    await expect(
      harness.resolveGitWorktreeSelector(`id:${visibleWt.id}`, undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).resolves.toBe(visibleWt)
    await expect(harness.resolveGitWorktreeSelector('name:scout')).rejects.toThrow(
      'selector_ambiguous'
    )

    // Warm-cache matchById path must also filter out the hidden twin.
    const warmHarness = makeSelectorHarness(store, [hiddenWt, visibleWt], { warmIndex: true })
    await expect(
      warmHarness.resolveGitWorktreeSelector(`id:${visibleWt.id}`, undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).resolves.toBe(visibleWt)
    const warmHiddenOnly = makeSelectorHarness(store, [hiddenWt], { warmIndex: true })
    await expect(
      warmHiddenOnly.resolveGitWorktreeSelector(`id:${hiddenWt.id}`, undefined, undefined, {
        excludeHiddenOrcadSources: true
      })
    ).rejects.toThrow('selector_not_found')
  })

  it('excludes hidden retained orcad folders in resolveWorkspaceCandidate and keeps WSL-moved rows untouched', async () => {
    const { store, visibleFolder, localRepo } = await seedCommittedOrcadSource()
    const harness = makeSelectorHarness(store, [])
    await expect(
      harness.resolveWorkspaceCandidate('name:hidden-folder', {
        matchFolders: true,
        excludeHiddenOrcadSources: true
      })
    ).rejects.toThrow('selector_not_found')
    await expect(
      harness.resolveWorkspaceCandidate('name:visible-folder', {
        matchFolders: true,
        excludeHiddenOrcadSources: true
      })
    ).resolves.toMatchObject({ kind: 'folder', folder: { id: visibleFolder.id } })

    const wslUserData = mkdtempSync(join(tmpdir(), 'orca-13620-wsl-'))
    tempDirs.push(wslUserData)
    seedWslMoveCutover(
      wslUserData,
      wslMoveCutoverFixture(
        'm-wsl',
        'retained',
        {},
        { repoIds: [localRepo.id], folderWorkspaceIds: [visibleFolder.id] }
      )
    )
    loadWslMoveFence(wslUserData)
    const localWt = makeWorktree(localRepo.id, '/local/app/wt', 'wt', LOCAL_EXECUTION_HOST_ID)
    expect(filterVisibleOrcadWorktrees(store, [localWt])).toEqual([localWt])
    expect(filterVisibleOrcadFolderWorkspaces(store, [visibleFolder])).toEqual([visibleFolder])
    expect(isHiddenOrcadFolderWorkspace(store, visibleFolder.id)).toBe(false)
  })

  it('enriches pushTarget.localBranchName from the visible SSH twin instead of hitting selector_ambiguous', async () => {
    const { store, sshRepo } = await seedCommittedOrcadSource()
    const otherTarget: SshTarget = {
      id: 'ssh-live',
      label: 'Live',
      host: 'live.example.com',
      port: 22,
      username: 'deploy',
      generation: 1
    }
    store.addSshTarget(otherTarget)
    const liveHost = toSshExecutionHostId(otherTarget.id)
    const liveRepo: Repo = {
      id: 'repo-shared',
      path: '/srv/app',
      displayName: 'app',
      badgeColor: '#000000',
      addedAt: 0,
      connectionId: otherTarget.id
    }
    store.addRepo(liveRepo)
    const hiddenWt = makeWorktree(sshRepo.id, '/srv/app/scout', 'scout', SSH_HOST)
    const liveWt = {
      ...makeWorktree(liveRepo.id, '/srv/app/scout', 'scout', liveHost),
      branch: 'refs/heads/feat-live'
    }
    const selectors = makeSelectorHarness(store, [hiddenWt, liveWt])
    const resolveRuntimeGitTarget = vi.fn(() => {
      throw new Error('resolveRuntimeGitTarget must not be called')
    })
    const metaHost = {
      ...selectors,
      store,
      resolveRuntimeGitTarget,
      resolveFolderWorkspaceSelector: () => null,
      worktreeLineage: {
        resolveParent: async () => {
          throw new Error('unused')
        },
        validateParent: () => {},
        readStoreInstallationId: async () => undefined
      },
      invalidateResolvedWorktreeCache: () => {},
      invalidateWorktreeScanCacheForRepo: () => {},
      notifyWorktreesChanged: () => {},
      showManagedWorktree: async (selector: string) =>
        selectors.resolveGitWorktreeSelector(selector, undefined, undefined, {
          excludeHiddenOrcadSources: true
        })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: calls the real updateManagedWorktreeMeta implementation with the minimal stub above.
    const metaProto = RuntimeWorkspaceMetadata.prototype as unknown as {
      updateManagedWorktreeMeta: (...args: unknown[]) => Promise<unknown>
    }
    await metaProto.updateManagedWorktreeMeta.call(
      metaHost,
      'name:scout',
      { pushTarget: { remoteName: 'origin', branchName: 'feat-live' } },
      undefined,
      { excludeHiddenOrcadSources: true }
    )
    expect(resolveRuntimeGitTarget).not.toHaveBeenCalled()
    expect(readWorktreeMetaForHost(store, liveWt.id, liveHost)?.pushTarget).toEqual({
      remoteName: 'origin',
      branchName: 'feat-live',
      localBranchName: 'feat-live'
    })
  })

  it('hides retained orcad folder workspaces and refuses updating them', async () => {
    const { store, hiddenFolder, visibleFolder } = await seedCommittedOrcadSource()
    expect(isHiddenOrcadFolderWorkspace(store, hiddenFolder.id)).toBe(true)
    expect(isHiddenOrcadFolderWorkspace(store, visibleFolder.id)).toBe(false)
    expect(
      filterVisibleOrcadFolderWorkspaces(store, [hiddenFolder, visibleFolder]).map((f) => f.id)
    ).toEqual([visibleFolder.id])

    const updateSpy = vi.spyOn(store, 'updateFolderWorkspace')
    const controller = new RuntimeProjectGroupController({
      getStore: () => store,
      resolveRepo: async () => {
        throw new Error('unused')
      },
      notifyReposChanged: () => {},
      resolveFolderConnectionId: () => null,
      teardownFolderWorkspacePtys: async () => {},
      acquireFileWatcherRemoval: async () => ({ finish: async () => {} }),
      cleanupRemovedFolderWorkspaceState: () => {},
      emitWorktreeLifecycle: () => {}
    })
    expect(
      await controller.updateFolderWorkspace(
        hiddenFolder.id,
        { workspaceStatus: 'in-review' },
        { excludeHiddenOrcadSources: true }
      )
    ).toBeNull()
    expect(updateSpy).not.toHaveBeenCalled()

    const updated = await controller.updateFolderWorkspace(
      visibleFolder.id,
      { workspaceStatus: 'in-review' },
      { excludeHiddenOrcadSources: true }
    )
    expect(updated?.workspaceStatus).toBe('in-review')
  })

  it('threads excludeHiddenOrcadSources on worktree.show, worktree.set, and folderWorkspace.update with status warnings', async () => {
    const showManagedWorktree = vi.fn(async () => ({ id: 'repo-1::/w', hostId: 'local' }))
    const updateManagedWorktreeMeta = vi.fn<
      (...args: unknown[]) => Promise<{ id: string; hostId: string }>
    >(async () => ({ id: 'repo-1::/w', hostId: 'local' }))
    const updateFolderWorkspace = vi.fn(
      async (_id: string, updates: { workspaceStatus?: string }) => ({
        id: 'folder-1',
        workspaceStatus: updates.workspaceStatus
      })
    )
    const runtime = {
      showManagedWorktree,
      updateManagedWorktreeMeta,
      updateFolderWorkspace,
      readBotWorkspacePlace: () => null,
      getUIState: () => ({
        workspaceStatuses: [
          { id: 'todo', label: 'Todo', isDefault: true },
          { id: 'in-review', label: 'In Review' }
        ]
      })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC handlers read only the stubbed runtime methods above.
    const ctx = { runtime } as unknown as Parameters<typeof WORKTREE_SHOW_METHOD.handler>[1]

    await WORKTREE_SHOW_METHOD.handler(WorktreeShow.parse({ worktree: 'name:scout' }), ctx)
    expect(showManagedWorktree).toHaveBeenCalledWith('name:scout', undefined, {
      matchFolders: false,
      excludeHiddenOrcadSources: true
    })

    await WORKTREE_SET_METHOD.handler(
      WorktreeSet.parse({ worktree: 'name:scout', workspaceStatus: 'in-review' }),
      ctx
    )
    expect(updateManagedWorktreeMeta.mock.calls[0]?.[3]).toEqual({
      excludeHiddenOrcadSources: true
    })

    const updateMethod = FOLDER_WORKSPACE_METHODS.find((m) => m.name === 'folderWorkspace.update')!
    const badStatus = await updateMethod.handler(
      FolderWorkspaceUpdate.parse({
        folderWorkspaceId: 'folder-1',
        updates: { workspaceStatus: 'nonsense' }
      }),
      ctx
    )
    expect(updateFolderWorkspace).toHaveBeenCalledWith(
      'folder-1',
      { workspaceStatus: 'nonsense' },
      { requireUniqueId: undefined, excludeHiddenOrcadSources: true }
    )
    expect(badStatus).toMatchObject({
      warnings: [
        {
          code: 'UNKNOWN_WORKSPACE_STATUS',
          details: { requestedId: 'nonsense', effectiveId: 'todo', validIds: ['todo', 'in-review'] }
        }
      ]
    })

    const goodStatus = await updateMethod.handler(
      FolderWorkspaceUpdate.parse({
        folderWorkspaceId: 'folder-1',
        updates: { workspaceStatus: 'in-review' }
      }),
      ctx
    )
    expect(goodStatus).not.toHaveProperty('warnings')

    const prepareWorkspaceAttentionAcknowledgement = vi.fn(async () => ({ reads: [] }))
    const acknowledgeNotificationAttention = vi.fn()
    const rawAckCtx = {
      runtime: {
        ...runtime,
        prepareWorkspaceAttentionAcknowledgement,
        acknowledgeNotificationAttention
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worktree.set reads only these stubbed runtime methods.
    const ackCtx = rawAckCtx as unknown as Parameters<typeof WORKTREE_SET_METHOD.handler>[1]
    await WORKTREE_SET_METHOD.handler(
      WorktreeSet.parse({
        worktree: 'name:scout',
        isUnread: false,
        acknowledgeAttention: true
      }),
      ackCtx
    )
    expect(prepareWorkspaceAttentionAcknowledgement).toHaveBeenCalledWith('name:scout', {
      excludeHiddenOrcadSources: true
    })
  })

  it('filters duplicate-ID orcad folder workspaces by row identity while preserving unique-ID refusal', async () => {
    const { store, hiddenFolder, visibleFolder } = await seedCommittedOrcadSource()
    const visibleTwin: FolderWorkspace = {
      ...visibleFolder,
      id: hiddenFolder.id,
      name: 'visible-twin'
    }
    expect(isHiddenOrcadFolderWorkspaceRow(store, hiddenFolder)).toBe(true)
    expect(isHiddenOrcadFolderWorkspaceRow(store, visibleTwin)).toBe(false)
    expect(
      filterVisibleOrcadFolderWorkspaces(store, [hiddenFolder, visibleTwin]).map((f) => f.name)
    ).toEqual(['visible-twin'])

    const withBoth = Object.assign(Object.create(store), {
      getFolderWorkspaces: () => [hiddenFolder, visibleTwin],
      getFolderWorkspace: (id: string) => (id === hiddenFolder.id ? visibleTwin : undefined)
    })
    expect(isHiddenOrcadFolderWorkspace(withBoth, hiddenFolder.id)).toBe(false)
    const withHiddenWinning = Object.assign(Object.create(store), {
      getFolderWorkspaces: () => [visibleTwin, hiddenFolder],
      getFolderWorkspace: (id: string) => (id === hiddenFolder.id ? hiddenFolder : undefined)
    })
    expect(isHiddenOrcadFolderWorkspace(withHiddenWinning, hiddenFolder.id)).toBe(true)
    expect(() =>
      assertUniqueIdAndVisibleFolder(withBoth, hiddenFolder.id, {
        requireUniqueId: true,
        excludeHiddenOrcadSources: true
      })
    ).toThrow(/belongs to 2 folder workspaces/)
  })

  it('keeps pushTarget metadata writes non-fatal when local git options throw', async () => {
    const { store, localRepo } = await seedCommittedOrcadSource()
    const localWt = makeWorktree(localRepo.id, '/local/app/wt', 'local-wt', LOCAL_EXECUTION_HOST_ID)
    const selectors = makeSelectorHarness(store, [localWt])
    const getProjectsSpy = vi.spyOn(store, 'getProjects').mockImplementationOnce(() => {
      throw new Error('Project runtime requires repair')
    })
    const metaHost = {
      ...selectors,
      store,
      resolveFolderWorkspaceSelector: () => null,
      worktreeLineage: {
        resolveParent: async () => {
          throw new Error('unused')
        },
        validateParent: () => {},
        readStoreInstallationId: async () => undefined
      },
      invalidateResolvedWorktreeCache: () => {},
      invalidateWorktreeScanCacheForRepo: () => {},
      notifyWorktreesChanged: () => {},
      showManagedWorktree: async (selector: string) =>
        selectors.resolveGitWorktreeSelector(selector, undefined, undefined, {
          excludeHiddenOrcadSources: true
        })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: calls the real updateManagedWorktreeMeta implementation with the minimal stub above.
    const metaProto = RuntimeWorkspaceMetadata.prototype as unknown as {
      updateManagedWorktreeMeta: (...args: unknown[]) => Promise<unknown>
    }
    await metaProto.updateManagedWorktreeMeta.call(
      metaHost,
      'name:local-wt',
      { pushTarget: { remoteName: 'origin', branchName: 'feat' } },
      undefined,
      { excludeHiddenOrcadSources: true }
    )
    expect(getProjectsSpy).toHaveBeenCalledTimes(1)
    expect(readWorktreeMetaForHost(store, localWt.id, LOCAL_EXECUTION_HOST_ID)?.pushTarget).toEqual(
      { remoteName: 'origin', branchName: 'feat' }
    )
  })

  it('rechecks hidden-orcad visibility after awaiting lineage parent resolution before writing', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-13620-race-'))
    tempDirs.push(userDataPath)
    installTempUserData(userDataPath)
    const store = createSqliteTestStore(Store, { dataFile: join(userDataPath, 'orca-data.json') })
    store.addSshTarget(SSH_TARGET)
    const sshRepo: Repo = {
      id: 'repo-race',
      path: '/srv/race',
      displayName: 'race',
      badgeColor: '#000000',
      addedAt: 0,
      connectionId: SSH_TARGET.id
    }
    store.addRepo(sshRepo)
    const wt = makeWorktree(sshRepo.id, '/srv/race/wt', 'race-wt', SSH_HOST)
    const parentWt = makeWorktree(sshRepo.id, '/srv/race/parent', 'parent-wt', SSH_HOST)
    const selectors = makeSelectorHarness(store, [wt, parentWt])
    const setMetaSpy = vi.spyOn(store, 'setWorktreeMeta')
    const metaHost = {
      ...selectors,
      store,
      resolveFolderWorkspaceSelector: () => null,
      worktreeLineage: {
        resolveParent: async () => {
          const claims = new SshTargetOrcadClaims(store)
          const fenced = await fenceOrcadMigrationSource({
            userDataPath,
            store,
            claims,
            targetId: SSH_TARGET.id,
            destinationEnvironmentId: 'env-dest',
            destinationName: 'Dest server',
            terminalProof: { verdict: 'exited', provenPtyIds: [] }
          })
          if (fenced.outcome !== 'fenced') {
            throw new Error(`expected fenced outcome, got ${fenced.outcome}`)
          }
          const context = {
            userDataPath,
            store,
            claims,
            destination: fakeOrcadMigrationDestination()
          }
          await stageOrcadMigrationDestination(context, fenced.cutover.migrationId)
          await commitOrcadMigrationDestination(context, fenced.cutover.migrationId)
          return { type: 'worktree' as const, worktree: parentWt }
        },
        validateParent: () => {},
        readStoreInstallationId: async () => undefined
      },
      invalidateResolvedWorktreeCache: () => {},
      invalidateWorktreeScanCacheForRepo: () => {},
      notifyWorktreesChanged: () => {},
      showManagedWorktree: async (selector: string) =>
        selectors.resolveGitWorktreeSelector(selector, undefined, undefined, {
          excludeHiddenOrcadSources: true
        })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: calls the real updateManagedWorktreeMeta implementation with the minimal stub above.
    const metaProto = RuntimeWorkspaceMetadata.prototype as unknown as {
      updateManagedWorktreeMeta: (...args: unknown[]) => Promise<unknown>
    }
    await expect(
      metaProto.updateManagedWorktreeMeta.call(
        metaHost,
        'name:race-wt',
        { lineage: { parentWorktree: 'name:parent-wt' }, workspaceStatus: 'in-review' },
        undefined,
        { excludeHiddenOrcadSources: true }
      )
    ).rejects.toThrow('selector_not_found')
    expect(setMetaSpy).not.toHaveBeenCalled()
  })
})
