import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeTestStores, createStore, testState } from '../../persistence/persistence-test-harness'
import { AutomationService } from '../automation-service'

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.dir
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`encrypted:${plaintext}`, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8').slice('encrypted:'.length)
  }
}))

let root = ''
let repoPath = ''
let linkedWorktreePath = ''
let plainFolderPath = ''

const SCHEDULE = {
  timezone: 'UTC',
  rrule: '*/30 * * * *',
  dtstart: Date.parse('2026-11-01T00:00:00Z')
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function waitForSettledRun(
  store: Awaited<ReturnType<typeof createStore>>,
  run: { id: string; automationId: string }
) {
  return vi.waitFor(
    () => {
      const row = store.listAutomationRuns(run.automationId).find((entry) => entry.id === run.id)
      expect(row).toBeDefined()
      expect(row!.status).not.toBe('pending')
      expect(row!.status).not.toBe('dispatching')
      return row!
    },
    { timeout: 5_000 }
  )
}

function initGitRepoWithWorktree(): void {
  repoPath = join(root, 'repo')
  linkedWorktreePath = join(root, 'linked-wt')
  plainFolderPath = join(root, 'plain-folder')
  mkdirSync(repoPath, { recursive: true })
  mkdirSync(plainFolderPath, { recursive: true })
  execFileSync('git', ['init', '--quiet'], { cwd: repoPath })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoPath })
  writeFileSync(join(repoPath, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repoPath })
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: repoPath })
  execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'wt-branch', linkedWorktreePath], {
    cwd: repoPath
  })
}

function altSpelling(pathValue: string): string {
  if (process.platform === 'win32') {
    return pathValue.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()).replace(/\\/g, '/')
  }
  return `${pathValue}/`
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orca-existing-ws-guard-'))
  testState.dir = join(root, 'userData')
  mkdirSync(testState.dir, { recursive: true })
  initGitRepoWithWorktree()
})

afterEach(async () => {
  await closeTestStores()
  rmSync(root, { recursive: true, force: true })
})

describe('existing-mode workspace overlap and git index.lock guards (#18690)', () => {
  it('serializes concurrent runNow across automations sharing a checkout and refuses the second', async () => {
    const store = await createStore()
    store.addRepo({
      id: 'r1',
      path: repoPath,
      displayName: 'repo',
      badgeColor: '#fff',
      addedAt: 1
    })
    const autoA = store.createAutomation({
      name: 'Auto A',
      prompt: 'A',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: `r1::${repoPath}`,
      ...SCHEDULE
    })
    const autoB = store.createAutomation({
      name: 'Auto B',
      prompt: 'B',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: `r1::${altSpelling(repoPath)}`,
      ...SCHEDULE
    })

    const launchStarted = createDeferred<void>()
    const releaseLaunch = createDeferred<void>()
    const launch = vi.fn(
      async (req: { automation: { id: string; workspaceId: string | null } }) => {
        launchStarted.resolve()
        await releaseLaunch.promise
        return {
          workspaceId: req.automation.workspaceId ?? `r1::${repoPath}`,
          terminalSessionId: `tab-${req.automation.id}`
        }
      }
    )
    const service = new AutomationService(store, {
      terminalLauncher: { launch, available: () => true }
    })

    const runA = await service.runNow(autoA.id)
    await launchStarted.promise
    const runB = await service.runNow(autoB.id)
    releaseLaunch.resolve()
    const [resultA, resultB] = await Promise.all([
      waitForSettledRun(store, runA),
      waitForSettledRun(store, runB)
    ])

    expect(resultA.status).toBe('dispatched')
    expect(resultB.status).toBe('skipped_unavailable')
    expect(resultB.error).toMatch(/already active in this workspace/i)
    expect(launch).toHaveBeenCalledTimes(1)

    // Subsequent run while A stays dispatched is also refused.
    const resultB2 = await waitForSettledRun(store, await service.runNow(autoB.id))
    expect(resultB2.status).toBe('skipped_unavailable')
    expect(resultB2.error).toMatch(/already active in this workspace/i)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('blocks same-automation reuseSession:false overlap in existing mode while allowing new_per_run', async () => {
    const store = await createStore()
    store.addRepo({
      id: 'r1',
      path: repoPath,
      displayName: 'repo',
      badgeColor: '#fff',
      addedAt: 1
    })
    const existingAuto = store.createAutomation({
      name: 'Existing no reuse',
      prompt: 'Run',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: `r1::${repoPath}`,
      reuseSession: false,
      ...SCHEDULE
    })
    const isolatedAuto = store.createAutomation({
      name: 'New per run',
      prompt: 'Run',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'new_per_run',
      ...SCHEDULE
    })
    let seq = 0
    const launch = vi.fn(
      async (req: { automation: { workspaceMode: string; workspaceId: string | null } }) => {
        seq += 1
        return {
          workspaceId:
            req.automation.workspaceMode === 'existing'
              ? (req.automation.workspaceId ?? `r1::${repoPath}`)
              : `r1::/wt/new-${seq}`,
          terminalSessionId: `tab-${seq}`
        }
      }
    )
    const service = new AutomationService(store, {
      terminalLauncher: { launch, available: () => true }
    })

    expect((await waitForSettledRun(store, await service.runNow(existingAuto.id))).status).toBe(
      'dispatched'
    )
    const secondExisting = await waitForSettledRun(store, await service.runNow(existingAuto.id))
    expect(secondExisting.status).toBe('skipped_unavailable')
    expect(secondExisting.error).toMatch(/already active in this workspace/i)

    expect((await waitForSettledRun(store, await service.runNow(isolatedAuto.id))).status).toBe(
      'dispatched'
    )
    expect((await waitForSettledRun(store, await service.runNow(isolatedAuto.id))).status).toBe(
      'dispatched'
    )
    expect(launch).toHaveBeenCalledTimes(3)
  })

  it('allows same-automation chat reuseSession to queue while still blocking another automation', async () => {
    const store = await createStore()
    store.addRepo({
      id: 'r1',
      path: repoPath,
      displayName: 'repo',
      badgeColor: '#fff',
      addedAt: 1
    })
    const chatA = store.createAutomation({
      name: 'Chat A',
      prompt: 'A',
      agentId: 'claude',
      projectId: 'r1',
      launchSetupPatch: { surface: 'chat' },
      reuseSession: true,
      workspaceMode: 'existing',
      workspaceId: `r1::${repoPath}`,
      ...SCHEDULE
    })
    const chatB = store.createAutomation({
      name: 'Chat B',
      prompt: 'B',
      agentId: 'claude',
      projectId: 'r1',
      launchSetupPatch: { surface: 'chat' },
      reuseSession: true,
      workspaceMode: 'existing',
      workspaceId: `r1::${repoPath}`,
      ...SCHEDULE
    })
    const chatDispatcher = vi.fn(async () => ({
      workspaceId: `r1::${repoPath}`,
      terminalSessionId: null,
      sessionKind: 'chat' as const,
      chatSessionId: 'chat-1'
    }))
    const service = new AutomationService(store, {
      chatDispatcher,
      terminalLauncher: {
        launch: vi.fn(async () => ({
          workspaceId: `r1::${repoPath}`,
          terminalSessionId: 'tab-unused'
        })),
        available: () => true
      }
    })

    expect((await waitForSettledRun(store, await service.runNow(chatA.id))).status).toBe(
      'dispatched'
    )
    expect((await waitForSettledRun(store, await service.runNow(chatA.id))).status).toBe(
      'dispatched'
    )
    const blockedB = await waitForSettledRun(store, await service.runNow(chatB.id))
    expect(blockedB.status).toBe('skipped_unavailable')
    expect(blockedB.error).toMatch(/already active in this workspace/i)
    expect(chatDispatcher).toHaveBeenCalledTimes(2)
  })

  it('refuses persistent .git/index.lock in a main repo and a linked worktree without deleting it', async () => {
    const store = await createStore()
    store.addRepo({
      id: 'r1',
      path: repoPath,
      displayName: 'repo',
      badgeColor: '#fff',
      addedAt: 1
    })
    const mainAuto = store.createAutomation({
      name: 'Main repo',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: `r1::${repoPath}`,
      ...SCHEDULE
    })
    const wtAuto = store.createAutomation({
      name: 'Linked worktree',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: `r1::${linkedWorktreePath}`,
      ...SCHEDULE
    })
    const launch = vi.fn(async (req: { automation: { workspaceId: string | null } }) => ({
      workspaceId: req.automation.workspaceId ?? `r1::${repoPath}`,
      terminalSessionId: 'tab-1'
    }))
    const service = new AutomationService(store, {
      terminalLauncher: { launch, available: () => true }
    })

    const mainLock = join(repoPath, '.git', 'index.lock')
    writeFileSync(mainLock, '')
    const mainRefused = await waitForSettledRun(store, await service.runNow(mainAuto.id))
    expect(mainRefused.status).toBe('skipped_unavailable')
    expect(mainRefused.error).toMatch(/\.git\/index\.lock/)
    expect(existsSync(mainLock)).toBe(true)
    rmSync(mainLock)
    expect((await waitForSettledRun(store, await service.runNow(mainAuto.id))).status).toBe(
      'dispatched'
    )

    const linkedGitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: linkedWorktreePath,
      encoding: 'utf-8'
    }).trim()
    const linkedLock = join(linkedGitDir, 'index.lock')
    writeFileSync(linkedLock, '')
    const wtRefused = await waitForSettledRun(store, await service.runNow(wtAuto.id))
    expect(wtRefused.status).toBe('skipped_unavailable')
    expect(wtRefused.error).toMatch(/\.git\/index\.lock/)
    expect(existsSync(linkedLock)).toBe(true)
    rmSync(linkedLock)
    expect((await waitForSettledRun(store, await service.runNow(wtAuto.id))).status).toBe(
      'dispatched'
    )
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('allows an existing-mode non-git folder workspace to dispatch normally', async () => {
    const store = await createStore()
    store.addRepo({
      id: 'r-folder',
      path: plainFolderPath,
      displayName: 'folder',
      badgeColor: '#fff',
      addedAt: 1,
      kind: 'folder'
    })
    const folderAuto = store.createAutomation({
      name: 'Folder',
      prompt: 'Check',
      agentId: 'claude',
      projectId: 'r-folder',
      workspaceMode: 'existing',
      workspaceId: `r-folder::${plainFolderPath}`,
      ...SCHEDULE
    })
    const launch = vi.fn(async () => ({
      workspaceId: `r-folder::${plainFolderPath}`,
      terminalSessionId: 'tab-folder'
    }))
    const service = new AutomationService(store, {
      terminalLauncher: { launch, available: () => true }
    })

    expect((await waitForSettledRun(store, await service.runNow(folderAuto.id))).status).toBe(
      'dispatched'
    )
    expect(launch).toHaveBeenCalledTimes(1)
  })
})
