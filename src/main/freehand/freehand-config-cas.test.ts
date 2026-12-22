import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const realFs: {
  rename: typeof fsPromises.rename | null
  link: typeof fsPromises.link | null
  open: typeof fsPromises.open | null
} = vi.hoisted(() => ({ rename: null, link: null, open: null }))

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof fsPromises>()
  realFs.rename = fs.rename
  realFs.link = fs.link
  realFs.open = fs.open
  return {
    ...fs,
    rename: vi.fn(fs.rename),
    link: vi.fn(fs.link),
    open: vi.fn(fs.open)
  }
})

import { prepareFreehandTextTaskPolicy } from '../text-generation/policies/source-control-freehand-policy'
import { applyFreehandManagedHooks } from './hook-config'
import { FreehandHookService } from './hook-service'
import {
  FREEHAND_HOOK_EVENTS,
  getFreehandManagedCommand,
  getFreehandManagedScriptPath
} from './hook-settings'
import { markFreehandWorkspaceTrusted } from './workspace-trust'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  if (realFs.rename) {
    vi.mocked(fsPromises.rename).mockImplementation(realFs.rename)
  }
  if (realFs.link) {
    vi.mocked(fsPromises.link).mockImplementation(realFs.link)
  }
  if (realFs.open) {
    vi.mocked(fsPromises.open).mockImplementation(realFs.open)
  }
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Freehand CAS publication under post-check external saves', () => {
  it('preserves a competing untrusted decision written after assertCurrent and before hold rename', async () => {
    const fakeHome = makeTempDir('orca-fh-cas-home-')
    const freehandHome = makeTempDir('orca-fh-cas-cfg-')
    const workspace = makeTempDir('orca-fh-cas-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    const backupPath = `${configPath}.bak`
    writeFileSync(configPath, `${JSON.stringify({ model: 'gpt-5.4' }, null, 2)}\n`)
    writeFileSync(backupPath, '{"backup":"keep"}\n')

    let injected = false
    vi.mocked(fsPromises.rename).mockImplementation(async (from, to) => {
      if (!injected && from === configPath && String(to).endsWith('.held')) {
        injected = true
        writeFileSync(
          configPath,
          `${JSON.stringify({ model: 'gpt-5.4', projects: { [canonicalWs]: 'untrusted' } }, null, 2)}\n`
        )
      }
      return await realFs.rename!(from, to)
    })

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])

    expect(injected).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'gpt-5.4',
      projects: { [canonicalWs]: 'untrusted' }
    })
    expect(readFileSync(backupPath, 'utf8')).toBe('{"backup":"keep"}\n')
  })

  it('preserves a competing untrusted decision created after hold rename and before exclusive link', async () => {
    const fakeHome = makeTempDir('orca-fh-cas-link-home-')
    const freehandHome = makeTempDir('orca-fh-cas-link-cfg-')
    const workspace = makeTempDir('orca-fh-cas-link-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    writeFileSync(configPath, `${JSON.stringify({ model: 'gpt-5.4' }, null, 2)}\n`)

    let injected = false
    vi.mocked(fsPromises.link).mockImplementation(async (from, to) => {
      if (!injected && to === configPath) {
        injected = true
        writeFileSync(
          configPath,
          `${JSON.stringify({ model: 'gpt-5.4', projects: { [canonicalWs]: 'untrusted' } }, null, 2)}\n`
        )
      }
      return await realFs.link!(from, to)
    })

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])

    expect(injected).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'gpt-5.4',
      projects: { [canonicalWs]: 'untrusted' }
    })
  })

  it('preserves a competing untrusted decision created right before initial-create link', async () => {
    const fakeHome = makeTempDir('orca-fh-cas-create-home-')
    const freehandHome = makeTempDir('orca-fh-cas-create-cfg-')
    const workspace = makeTempDir('orca-fh-cas-create-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')

    let injected = false
    vi.mocked(fsPromises.link).mockImplementation(async (from, to) => {
      if (!injected && to === configPath) {
        injected = true
        writeFileSync(
          configPath,
          `${JSON.stringify({ projects: { [canonicalWs]: 'untrusted' } }, null, 2)}\n`
        )
      }
      return await realFs.link!(from, to)
    })

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])

    expect(injected).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      projects: { [canonicalWs]: 'untrusted' }
    })
  })

  it('preserves competing external model and hook edits during install and remove post-check windows', async () => {
    const home = makeTempDir('orca-fh-cas-hook-home-')
    const freehandHome = join(home, '.freehand')
    mkdirSync(freehandHome, { recursive: true })
    const configPath = join(freehandHome, 'config.json')
    vi.stubEnv('HOME', home)
    vi.stubEnv('FREEHAND_HOME', freehandHome)

    writeFileSync(configPath, `${JSON.stringify({ model: 'old-model' }, null, 2)}\n`)
    let injectedInstallRename = false
    vi.mocked(fsPromises.rename).mockImplementation(async (from, to) => {
      if (!injectedInstallRename && from === configPath && String(to).endsWith('.held')) {
        injectedInstallRename = true
        writeFileSync(
          configPath,
          `${JSON.stringify({ model: 'new-model', hooks: { post_turn: ['~/user.sh'] } }, null, 2)}\n`
        )
      }
      return await realFs.rename!(from, to)
    })
    const service = new FreehandHookService()
    const installConflict = await service.install()
    expect(injectedInstallRename).toBe(true)
    expect(installConflict.state).toBe('error')
    expect(installConflict.detail).toContain('changed during install')
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'new-model',
      hooks: { post_turn: ['~/user.sh'] }
    })

    vi.mocked(fsPromises.rename).mockImplementation(realFs.rename!)
    const installed = applyFreehandManagedHooks(
      { model: 'new-model' },
      FREEHAND_HOOK_EVENTS,
      getFreehandManagedCommand(getFreehandManagedScriptPath()),
      (cmd) => cmd.includes('freehand-hook')
    )
    writeFileSync(configPath, `${JSON.stringify(installed.config, null, 2)}\n`)
    let injectedRemoveLink = false
    vi.mocked(fsPromises.link).mockImplementation(async (from, to) => {
      if (!injectedRemoveLink && to === configPath) {
        injectedRemoveLink = true
        writeFileSync(
          configPath,
          `${JSON.stringify({ model: 'edited-during-remove', hooks: { pre_bash: ['~/keep.sh'] } }, null, 2)}\n`
        )
      }
      return await realFs.link!(from, to)
    })
    const removeConflict = await service.remove()
    expect(injectedRemoveLink).toBe(true)
    expect(removeConflict.state).toBe('error')
    expect(removeConflict.detail).toContain('changed during removal')
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'edited-during-remove',
      hooks: { pre_bash: ['~/keep.sh'] }
    })
  })

  it('falls back to exclusive file create when hard links are unsupported', async () => {
    const fakeHome = makeTempDir('orca-fh-cas-notsup-home-')
    const freehandHome = makeTempDir('orca-fh-cas-notsup-cfg-')
    const workspace = makeTempDir('orca-fh-cas-notsup-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    writeFileSync(configPath, `${JSON.stringify({ model: 'gpt-5.4' }, null, 2)}\n`)

    vi.mocked(fsPromises.link).mockRejectedValue(
      Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
    )

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])
    expect(existsSync(configPath)).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'gpt-5.4',
      projects: { [canonicalWs]: 'trusted' }
    })
  })

  it('recovers a stranded held config after abrupt termination before trust, status, or policy reads', async () => {
    const fakeHome = makeTempDir('orca-fh-recover-home-')
    const freehandHome = join(fakeHome, '.freehand')
    mkdirSync(freehandHome, { recursive: true })
    const workspace = makeTempDir('orca-fh-recover-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    const heldPath = `${configPath}.orca-hold.99999999.dead-gen.held`
    vi.stubEnv('HOME', fakeHome)
    vi.stubEnv('FREEHAND_HOME', freehandHome)

    const original = {
      model: 'gpt-5.4',
      hooks: { post_turn: ['~/user-hook.sh'] },
      projects: { '/existing/repo': 'untrusted' }
    }
    writeFileSync(heldPath, `${JSON.stringify(original, null, 2)}\n`)
    expect(existsSync(configPath)).toBe(false)

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(heldPath)).toBe(false)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      ...original,
      projects: { '/existing/repo': 'untrusted', [canonicalWs]: 'trusted' }
    })

    const heldPath2 = `${configPath}.orca-hold.99999999.dead-gen-2.held`
    await realFs.rename!(configPath, heldPath2)
    expect(existsSync(configPath)).toBe(false)
    expect(new FreehandHookService().getStatus().state).toBe('not_installed')
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(heldPath2)).toBe(false)

    const heldPath3 = `${configPath}.orca-hold.99999999.dead-gen-3.held`
    await realFs.rename!(configPath, heldPath3)
    const policy = await prepareFreehandTextTaskPolicy(
      { binary: 'freehand', args: [], label: 'Freehand', stdinPayload: 'hi' },
      { kind: 'local', cwd: workspace, env: { FREEHAND_HOME: freehandHome } },
      async (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
    )
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(heldPath3)).toBe(false)
    const staged = policy.taskFiles?.find((f) => f.name === 'config.json')
    expect(JSON.parse(staged?.content ?? '{}')).toMatchObject({ model: 'gpt-5.4' })
  })

  it('keeps a newer external config and drops a stranded held file when both exist', async () => {
    const fakeHome = makeTempDir('orca-fh-recover-newer-home-')
    const freehandHome = makeTempDir('orca-fh-recover-newer-cfg-')
    const workspace = makeTempDir('orca-fh-recover-newer-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    const heldPath = `${configPath}.orca-hold.99999999.stale.held`
    writeFileSync(heldPath, `${JSON.stringify({ model: 'old-model' })}\n`)
    writeFileSync(
      configPath,
      `${JSON.stringify({ model: 'newer-external', projects: { [canonicalWs]: 'untrusted' } })}\n`
    )

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])
    expect(existsSync(heldPath)).toBe(false)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'newer-external',
      projects: { [canonicalWs]: 'untrusted' }
    })
  })

  it.skipIf(process.platform === 'win32')(
    'recovers a dangling symlink target stranded in a held file',
    async () => {
      const fakeHome = makeTempDir('orca-fh-recover-link-home-')
      const freehandHome = makeTempDir('orca-fh-recover-link-cfg-')
      const targetDir = makeTempDir('orca-fh-recover-link-target-')
      const workspace = makeTempDir('orca-fh-recover-link-ws-')
      const canonicalWs = realpathSync.native(workspace)
      const targetPath = join(targetDir, 'real-config.json')
      const configLink = join(freehandHome, 'config.json')
      symlinkSync(targetPath, configLink)
      const heldPath = `${targetPath}.orca-hold.99999999.dangling.held`
      writeFileSync(heldPath, `${JSON.stringify({ model: 'symlink-model' })}\n`)

      await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
        fakeHome
      ])
      expect(existsSync(targetPath)).toBe(true)
      expect(existsSync(heldPath)).toBe(false)
      expect(JSON.parse(readFileSync(targetPath, 'utf8'))).toEqual({
        model: 'symlink-model',
        projects: { [canonicalWs]: 'trusted' }
      })
    }
  )

  it('preserves an external atomic replacement when fallback exclusive write fails', async () => {
    const fakeHome = makeTempDir('orca-fh-fb-home-')
    const freehandHome = makeTempDir('orca-fh-fb-cfg-')
    const workspace = makeTempDir('orca-fh-fb-ws-')
    const canonicalWs = realpathSync.native(workspace)
    const configPath = join(freehandHome, 'config.json')
    writeFileSync(configPath, `${JSON.stringify({ model: 'original' }, null, 2)}\n`)

    vi.mocked(fsPromises.link).mockRejectedValue(
      Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
    )

    let replacedOnce = false
    vi.mocked(fsPromises.open).mockImplementation(async (path, flags, mode) => {
      const handle = await realFs.open!(path, flags, mode)
      if (!replacedOnce && path === configPath && flags === 'wx') {
        replacedOnce = true
        vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
          const extTmp = `${configPath}.ext.tmp`
          writeFileSync(
            extTmp,
            `${JSON.stringify({ model: 'external-win', projects: { [canonicalWs]: 'untrusted' } }, null, 2)}\n`
          )
          await realFs.rename!(extTmp, configPath)
          throw Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' })
        })
      }
      return handle
    })

    await markFreehandWorkspaceTrusted(workspace, { FREEHAND_HOME: freehandHome }, fakeHome, [
      fakeHome
    ])
    expect(replacedOnce).toBe(true)
    expect(existsSync(configPath)).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      model: 'external-win',
      projects: { [canonicalWs]: 'untrusted' }
    })
  })
})
