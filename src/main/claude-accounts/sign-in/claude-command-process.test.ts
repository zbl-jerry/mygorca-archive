import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { spawnProcess, resolveClaudeCommand } = vi.hoisted(() => ({
  spawnProcess:
    vi.fn<(options: { program: string; args: string[]; env: NodeJS.ProcessEnv }) => unknown>(),
  resolveClaudeCommand: vi.fn()
}))

vi.mock('@orca/process-host', () => ({ spawnProcess }))
vi.mock('../../codex-cli/command', () => ({ resolveClaudeCommand }))
vi.mock('../../providers/shell-launch/windows/windows-interactive-login-spawn', () => ({
  buildWindowsHostInteractiveLoginSpawn: () => ({
    command: 'cmd.exe',
    args: [],
    stdio: 'ignore',
    windowsHide: true,
    cleanup: async () => {},
    getTerminationPid: () => null,
    waitForTerminationPid: async () => null,
    readExitCode: async () => 1
  })
}))

import { runClaudeCommandProcess } from './claude-command-process'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

function runWindowsLogin(resolvedCommand: string): Promise<string> {
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
  resolveClaudeCommand.mockReturnValue(resolvedCommand)
  const child = new EventEmitter()
  spawnProcess.mockReturnValue(child)
  const login = runClaudeCommandProcess(
    ['auth', 'login'],
    { windowsPath: 'C:\\config', linuxPath: null, wslDistro: null },
    60_000
  )
  child.emit('exit', 0)
  return login
}

describe('runClaudeCommandProcess Windows interactive login', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
    vi.unstubAllEnvs()
    spawnProcess.mockReset()
  })

  it('reports a missing CLI when no install was resolved', async () => {
    await expect(runWindowsLogin('claude')).rejects.toThrow('Claude Code CLI not found.')
  })

  it('reports the exit code when a resolved install fails', async () => {
    await expect(runWindowsLogin('C:\\Tools\\claude.exe')).rejects.toThrow(
      'Claude command exited with code 1.'
    )
  })

  it('applies agentCommandOverride and allowlisted proxy env, strips auth overrides and global proxy aliases, and fails closed on invalid overrides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-claude-login-override-'))
    const wrapper = join(dir, process.platform === 'win32' ? 'hicc.cmd' : 'hicc')
    writeFileSync(wrapper, '#!/bin/sh\n', { mode: 0o755 })
    try {
      vi.stubEnv('https_proxy', 'http://127.0.0.1:9999')
      vi.stubEnv('ALL_PROXY', 'http://127.0.0.1:9999')
      vi.stubEnv('ANTHROPIC_API_KEY', undefined)
      vi.stubEnv('ANTHROPIC_BASE_URL', undefined)
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', undefined)
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn()
      })
      spawnProcess.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit('close', 0))
        return child
      })

      await runClaudeCommandProcess(
        ['auth', 'status'],
        { windowsPath: '/managed/claude-home', linuxPath: null, wslDistro: null },
        60_000,
        {
          networkProxySettings: {
            httpProxyUrl: 'http://127.0.0.1:8080',
            httpProxyBypassRules: 'corp.local'
          },
          agentCommandOverride: `"${wrapper}" run claude`,
          agentEnv: {
            HTTPS_PROXY: 'http://127.0.0.1:8787',
            ANTHROPIC_API_KEY: 'sk-gateway',
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:9000',
            CLAUDE_CODE_OAUTH_TOKEN: 'leaked-token',
            CLAUDE_CONFIG_DIR: '/should-not-hijack'
          }
        }
      )

      const call = spawnProcess.mock.calls[0]?.[0]
      expect(call).toBeDefined()
      if (process.platform !== 'win32') {
        expect(call?.program).toBe(wrapper)
        expect(call?.args).toEqual(['run', 'claude', 'auth', 'status'])
      }
      expect(call?.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')
      expect(call?.env.https_proxy).toBeUndefined()
      expect(call?.env.ALL_PROXY).toBeUndefined()
      expect(call?.env.HTTP_PROXY).toBeUndefined()
      expect(call?.env.NO_PROXY).toBeUndefined()
      expect(call?.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(call?.env.ANTHROPIC_BASE_URL).toBeUndefined()
      expect(call?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
      expect(call?.env.CLAUDE_CONFIG_DIR).toBe('/managed/claude-home')

      // Both shell-syntax and unrunnable Command overrides fail closed before spawning.
      for (const invalidOverride of [
        'ANTHROPIC_BASE_URL=http://127.0.0.1:9000 claude',
        `"${join(dir, 'missing-wrapper')}"`
      ]) {
        await expect(
          runClaudeCommandProcess(
            ['auth', 'status'],
            { windowsPath: '/managed/claude-home', linuxPath: null, wslDistro: null },
            60_000,
            { agentCommandOverride: invalidOverride }
          )
        ).rejects.toThrow(/Settings -> Agents -> Claude Code -> Command/)
      }
      expect(spawnProcess).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
