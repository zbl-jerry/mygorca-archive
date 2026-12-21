import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import type * as NodeOs from 'node:os'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as AtomicFilePublication from '../../filesystem/atomic-file-publication'
import type * as HooksJsonWrite from '../../agent-hooks/installation/configuration/hooks-json-write'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { parseJsonWithoutByteOrderMark } from '../../../shared/text/byte-order-mark'

const hooksState: {
  homedir: string
  beforeAtomicWrite: null | ((targetPath: string) => void)
  beforeHooksWrite: null | ((configPath: string) => void)
} = vi.hoisted(() => ({
  homedir: '',
  beforeAtomicWrite: null,
  beforeHooksWrite: null
}))

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof NodeOs>('node:os')
  return { ...actual, homedir: () => hooksState.homedir }
})

vi.mock('../../filesystem/atomic-file-publication', async (importOriginal) => {
  const actual = await importOriginal<typeof AtomicFilePublication>()
  return {
    ...actual,
    writeFileAtomicallyIfUnchanged: (
      targetPath: string,
      expectedContents: string | null,
      contents: string,
      options?: Parameters<typeof actual.writeFileAtomicallyIfUnchanged>[3]
    ) => {
      const hook = hooksState.beforeAtomicWrite
      if (hook) {
        hook(targetPath)
      }
      return actual.writeFileAtomicallyIfUnchanged(targetPath, expectedContents, contents, options)
    }
  }
})

vi.mock('../../agent-hooks/installation/configuration/hooks-json-write', async (importOriginal) => {
  const actual = await importOriginal<typeof HooksJsonWrite>()
  return {
    ...actual,
    writeHooksJson: (
      configPath: string,
      config: Record<string, unknown>,
      options?: Parameters<typeof actual.writeHooksJson>[2]
    ) => {
      const hook = hooksState.beforeHooksWrite
      if (hook) {
        hook(configPath)
      }
      return actual.writeHooksJson(configPath, config, options)
    }
  }
})

import { ClaudeHookService } from '../../claude/hook-service'
import {
  CLAUDE_HOOK_SETTINGS,
  getStatusLineInstallMarkerPath
} from '../../claude/hooks/hook-settings'
import { getGuardedOperationHeldPath } from '../../filesystem/atomic-file-publication'
import { markQoderWorkspaceTrusted } from '../../qoder/workspace-trust'
import { markQwenWorkspaceTrusted } from '../../qwen-code/workspace-trust'
import { createAgentTrustOwnershipLedger } from './agent-trust-ownership-ledger'
import { getAntigravityTrustLedgerPath } from './antigravity-workspace-trust-ownership'
import { markAntigravityWorkspaceTrusted, markCopilotFolderTrusted } from './agent-trust-presets'
import { removeOrcaCreatedAntigravityTrust } from './antigravity-workspace-trust-removal'

let root = ''
let home = ''
let workspace = ''

function injectSentinel(path: string, extra: Record<string, unknown> = {}): void {
  const base = existsSync(path) ? parseJsonWithoutByteOrderMark(readFileSync(path, 'utf-8')) : {}
  const merged =
    base && typeof base === 'object' && !Array.isArray(base)
      ? { ...base, ...extra, sentinel_race: 'kept' }
      : { ...extra, sentinel_race: 'kept' }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`)
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function makeFakeSftp(initialFiles: Record<string, string>, onFirstConfigWrite?: () => void) {
  const files = new Map(Object.entries(initialFiles))
  const dirs = new Set<string>(['/', '/home/user'])
  let injected = false
  const noEnt = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 2 })
  const eExist = (path: string) => Object.assign(new Error(`EEXIST: ${path}`), { code: 4 })
  const sftp = {
    readFile: (path: string, _enc: string, cb: (err: unknown, data?: string) => void) => {
      const value = files.get(path)
      if (value === undefined) {
        cb(noEnt(path))
        return
      }
      cb(null, value)
    },
    writeFile: (path: string, content: string, _opts: unknown, cb: (err: unknown) => void) => {
      files.set(path, content)
      cb(null)
    },
    stat: (
      path: string,
      cb: (err: unknown, stats?: { mode: number; isDirectory: () => boolean }) => void
    ) => {
      if (files.has(path) || dirs.has(path)) {
        const isDir = !files.has(path)
        cb(null, { mode: isDir ? 0o040700 : 0o100600, isDirectory: () => isDir })
        return
      }
      cb(noEnt(path))
    },
    chmod: (path: string, _mode: number, cb: (err: unknown) => void) => {
      if (!injected && path.includes('/.claude/') && path.endsWith('.tmp')) {
        injected = true
        onFirstConfigWrite?.()
      }
      cb(null)
    },
    mkdir: (path: string, cb: (err: unknown) => void) => {
      if (dirs.has(path)) {
        cb(eExist(path))
        return
      }
      dirs.add(path)
      cb(null)
    },
    rename: (src: string, dst: string, cb: (err: unknown) => void) => {
      const value = files.get(src)
      if (value === undefined) {
        cb(noEnt(src))
        return
      }
      files.set(dst, value)
      files.delete(src)
      cb(null)
    },
    unlink: (path: string, cb: (err: unknown) => void) => {
      files.delete(path)
      cb(null)
    }
  }
  return {
    files,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal fake implementing only the SFTPWrapper methods exercised by installClaudeHooksRemote.
    sftp: sftp as unknown as SFTPWrapper
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orca-trust-cas-'))
  home = join(root, 'home')
  workspace = join(root, 'workspace')
  mkdirSync(home)
  mkdirSync(workspace)
  hooksState.homedir = home
  hooksState.beforeAtomicWrite = null
  hooksState.beforeHooksWrite = null
  vi.stubEnv('ORCA_USER_DATA_PATH', join(root, 'userData'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', '')
  vi.stubEnv('COPILOT_HOME', '')
  vi.stubEnv('QWEN_HOME', '')
  vi.stubEnv('QWEN_CONFIG_DIR', '')
  vi.stubEnv('QWEN_CLI_HOME', '')
  setAppEnvironment({
    getPath: () => join(root, 'userData'),
    getAppPath: () => join(root, 'app'),
    getVersion: () => '0.0.0',
    isPackaged: () => false,
    onWillQuit: () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
})

afterEach(() => {
  hooksState.beforeAtomicWrite = null
  hooksState.beforeHooksWrite = null
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('preflightTrust and Claude hook CAS retries (#18092)', () => {
  it('preserves concurrent Copilot config changes across retry', () => {
    const configPath = join(home, '.copilot', 'config.json')
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, '{"trustedFolders":["/existing"]}\n')
    let injected = false
    hooksState.beforeAtomicWrite = (target) => {
      if (target === configPath && !injected) {
        injected = true
        injectSentinel(configPath)
      }
    }

    markCopilotFolderTrusted(workspace, home)

    expect(injected).toBe(true)
    const result = readJson(configPath)
    expect(result.sentinel_race).toBe('kept')
    expect(result.trustedFolders).toEqual(['/existing', realpathSync.native(workspace)])
  })

  it('preserves concurrent Antigravity settings changes and skips ledger write after exhausted conflicts', () => {
    const configPath = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, '{"trustedWorkspaces":[]}\n')
    let injected = false
    hooksState.beforeAtomicWrite = (target) => {
      if (target === configPath && !injected) {
        injected = true
        injectSentinel(configPath)
      }
    }

    markAntigravityWorkspaceTrusted(workspace, home)

    expect(injected).toBe(true)
    const result = readJson(configPath)
    expect(result.sentinel_race).toBe('kept')
    expect(result.trustedWorkspaces).toEqual([realpathSync.native(workspace)])

    const ws2 = join(root, 'workspace-2')
    mkdirSync(ws2)
    let counter = 0
    hooksState.beforeAtomicWrite = (target) => {
      if (target === configPath) {
        counter += 1
        injectSentinel(configPath, { tick: counter })
      }
    }
    const beforeWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      markAntigravityWorkspaceTrusted(ws2, home)
    } finally {
      beforeWarn.mockRestore()
    }
    expect(counter).toBe(3)
    const ownership = createAgentTrustOwnershipLedger(getAntigravityTrustLedgerPath, (p) => p)
    expect(ownership.listConfigFiles(ws2)).toEqual([])
  })

  it('retries Antigravity trust removal and keeps ledger entry on exhausted conflicts', () => {
    const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    const ledgerPath = join(root, 'ledger.json')
    mkdirSync(dirname(settingsPath), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: ['/user/kept', workspace] }))
    const ownership = createAgentTrustOwnershipLedger(
      () => ledgerPath,
      (p) => p
    )
    ownership.record(settingsPath, workspace, workspace)
    let injected = false
    hooksState.beforeAtomicWrite = (target) => {
      if (target === settingsPath && !injected) {
        injected = true
        injectSentinel(settingsPath)
      }
    }

    removeOrcaCreatedAntigravityTrust(ledgerPath, workspace)

    expect(readJson(settingsPath)).toEqual({
      trustedWorkspaces: ['/user/kept'],
      sentinel_race: 'kept'
    })
    expect(ownership.listConfigFiles(workspace)).toEqual([])

    const ws2 = join(root, 'workspace-kept')
    writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: ['/user/kept', ws2] }))
    ownership.record(settingsPath, ws2, ws2)
    let counter = 0
    hooksState.beforeAtomicWrite = (target) => {
      if (target === settingsPath) {
        counter += 1
        injectSentinel(settingsPath, { tick: counter })
      }
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      removeOrcaCreatedAntigravityTrust(ledgerPath, ws2)
    } finally {
      warn.mockRestore()
    }
    expect(counter).toBe(3)
    expect(ownership.listConfigFiles(ws2)).toEqual([settingsPath])

    const wsHeld = join(root, 'workspace-held')
    const heldPath = getGuardedOperationHeldPath(settingsPath)
    rmSync(settingsPath, { force: true })
    writeFileSync(heldPath, JSON.stringify({ trustedWorkspaces: ['/user/kept', wsHeld] }))
    ownership.record(settingsPath, wsHeld, wsHeld)
    hooksState.beforeAtomicWrite = null
    removeOrcaCreatedAntigravityTrust(ledgerPath, wsHeld)
    expect(readJson(settingsPath)).toEqual({ trustedWorkspaces: ['/user/kept'] })
    expect(existsSync(heldPath)).toBe(false)
    expect(ownership.listConfigFiles(wsHeld)).toEqual([])
  })

  it('preserves concurrent changes for Qoder and Qwen Code trust writers', () => {
    const qoderPath = join(home, '.qoder', 'settings.json')
    mkdirSync(dirname(qoderPath), { recursive: true })
    writeFileSync(qoderPath, '{"permissions":{"trustDirectories":["/existing"]}}\n')
    let qoderInjected = false
    hooksState.beforeHooksWrite = (target) => {
      if (target === qoderPath && !qoderInjected) {
        qoderInjected = true
        injectSentinel(qoderPath)
      }
    }
    markQoderWorkspaceTrusted(workspace, {}, home, '.qoder')
    expect(qoderInjected).toBe(true)
    const qoderResult = readJson(qoderPath)
    expect(qoderResult).toMatchObject({
      sentinel_race: 'kept',
      permissions: { trustDirectories: ['/existing', realpathSync.native(workspace)] }
    })

    const qwenPath = join(home, '.qwen', 'settings.json')
    mkdirSync(dirname(qwenPath), { recursive: true })
    writeFileSync(qwenPath, '{"permissions":{"trustDirectories":["/existing"]}}\n')
    let qwenInjected = false
    hooksState.beforeHooksWrite = (target) => {
      if (target === qwenPath && !qwenInjected) {
        qwenInjected = true
        injectSentinel(qwenPath)
      }
    }
    markQwenWorkspaceTrusted(workspace, {}, home)
    expect(qwenInjected).toBe(true)
    const qwenResult = readJson(qwenPath)
    expect(qwenResult).toMatchObject({
      sentinel_race: 'kept',
      permissions: { trustDirectories: ['/existing', realpathSync.native(workspace)] }
    })
  })

  it('preserves concurrent Claude settings changes across local install, local remove, and remote install', async () => {
    const service = new ClaudeHookService()
    const configPath = service.getStatus().configPath
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, '{"existing":true}\n')

    const markerPath = getStatusLineInstallMarkerPath(CLAUDE_HOOK_SETTINGS)
    let installInjected = false
    let markerExistedOnFailedAttempt = false
    hooksState.beforeHooksWrite = (target) => {
      if (target === configPath && !installInjected) {
        installInjected = true
        markerExistedOnFailedAttempt = existsSync(markerPath)
        injectSentinel(configPath)
      }
    }
    expect(service.install({ claudeVersion: '2.1.300' }).state).toBe('installed')
    expect(installInjected).toBe(true)
    expect(markerExistedOnFailedAttempt).toBe(false)
    expect(existsSync(markerPath)).toBe(true)
    const installed = readJson(configPath)
    expect(installed.sentinel_race).toBe('kept')
    expect(installed.existing).toBe(true)
    expect(installed.hooks).toBeTruthy()
    expect(installed.statusLine).toBeTruthy()

    let removeInjected = false
    hooksState.beforeHooksWrite = (target) => {
      if (target === configPath && !removeInjected) {
        removeInjected = true
        injectSentinel(configPath, { after_remove_race: true })
      }
    }
    expect(service.remove().state).toBe('not_installed')
    expect(removeInjected).toBe(true)
    const removed = readJson(configPath)
    expect(removed.sentinel_race).toBe('kept')
    expect(removed.after_remove_race).toBe(true)

    const remoteConfigPath = '/home/user/.claude/settings.json'
    const remote = makeFakeSftp({ [remoteConfigPath]: '{"remoteExisting":true}\n' }, () => {
      remote.files.set(remoteConfigPath, '{"remoteExisting":true,"sentinel_race":"kept"}\n')
    })
    const status = await service.installRemote(remote.sftp, '/home/user')
    expect(status.state).toBe('installed')
    const remoteFinal = JSON.parse(remote.files.get(remoteConfigPath) ?? '{}')
    expect(remoteFinal.remoteExisting).toBe(true)
    expect(remoteFinal.sentinel_race).toBe('kept')
    expect(remoteFinal.hooks).toBeTruthy()
  })
})
