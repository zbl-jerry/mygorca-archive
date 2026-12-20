import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MCP_TOKEN_ENV } from '../../../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { partialRuntimeStore } from '../../construction/test-context/runtime-store-partial-fixture'
import { OrcaRuntimeService } from '../../orca-runtime'
import type * as ShimEnv from './claude-agent-teams-shim-env'

vi.mock('./claude-agent-teams-shim-env', async (importOriginal) => ({
  ...(await importOriginal<typeof ShimEnv>()),
  ensureClaudeAgentTeamsShimDir: async () => '/shim',
  resolveClaudeAgentTeamsShimBin: () => '/bin/orca'
}))

class InspectableRuntimeService extends OrcaRuntimeService {
  holdsAgentTeamsHandle(handle: string): boolean {
    return this.claudeAgentTeams.holdsHandle(handle)
  }
}

describe('Claude Agent Teams leader auth', () => {
  it('tells the CLI to drop the inherited OAuth token for a saved account', async () => {
    const runtime = new OrcaRuntimeService(null, undefined, {
      prepareClaudeAuth: async () => ({
        configDir: '/homes/b',
        provenance: 'profile:b',
        envPatch: { CLAUDE_CONFIG_DIR: '/homes/b' }
      })
    })

    const launch = await runtime.prepareClaudeAgentTeamsLeaderForHandle({
      handle: 'term-1',
      baseEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'account-a', ANTHROPIC_AUTH_TOKEN: 'gateway' },
      prepareAuth: true
    })

    expect(launch.envToDelete).toEqual(['CLAUDE_CODE_OAUTH_TOKEN'])
    expect(launch.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/homes/b' })
    expect(launch.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
  })

  it('returns Claude command override, respects claude-agent-teams precedence, scrubs global proxies, and avoids team leaks on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-claude-teams-cmd-'))
    const wrapper = join(dir, process.platform === 'win32' ? 'hicc.cmd' : 'hicc')
    writeFileSync(wrapper, '#!/bin/sh\n', { mode: 0o755 })
    try {
      const store = partialRuntimeStore({
        getSettings: () => ({
          httpProxyUrl: 'http://127.0.0.1:8080',
          httpProxyBypassRules: 'corp.local',
          agentCmdOverrides: { claude: `"${wrapper}" run claude` },
          agentDefaultEnv: { claude: { HTTPS_PROXY: 'http://127.0.0.1:8787' } }
        })
      })
      const runtime = new OrcaRuntimeService(store, undefined, {
        prepareClaudeAuth: async () => ({
          configDir: '/homes/b',
          provenance: 'profile:b',
          envPatch: { CLAUDE_CONFIG_DIR: '/homes/b' }
        })
      })

      const launch = await runtime.prepareClaudeAgentTeamsLeaderForHandle({
        handle: 'term-1',
        baseEnv: {
          https_proxy: 'http://127.0.0.1:8080',
          ALL_PROXY: 'http://127.0.0.1:8080',
          NO_PROXY: 'corp.local'
        },
        prepareAuth: true
      })

      expect(launch.command).toBe(wrapper)
      expect(launch.prefixArgs).toEqual(['run', 'claude'])
      expect(launch.env.HTTPS_PROXY).toBe('http://127.0.0.1:8787')
      expect(launch.env.ALL_PROXY).toBeUndefined()
      expect(launch.envToDelete).toEqual(
        expect.arrayContaining(['https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'NO_PROXY'])
      )

      // claude-agent-teams settings win over claude settings.
      const teamsPrecedenceStore = partialRuntimeStore({
        getSettings: () => ({
          httpProxyUrl: 'http://127.0.0.1:8080',
          agentDefaultEnv: {
            claude: { HTTPS_PROXY: 'http://127.0.0.1:8787' },
            'claude-agent-teams': { https_proxy: 'http://127.0.0.1:7777' }
          }
        })
      })
      const teamsRuntime = new OrcaRuntimeService(teamsPrecedenceStore)
      const teamsLaunch = await teamsRuntime.prepareClaudeAgentTeamsLeaderForHandle({
        handle: 'term-2',
        baseEnv: { HTTPS_PROXY: 'http://127.0.0.1:8080' },
        prepareAuth: true
      })
      expect(teamsLaunch.command).toBeUndefined()
      expect(teamsLaunch.env.https_proxy).toBe('http://127.0.0.1:7777')
      expect(teamsLaunch.env.HTTPS_PROXY).toBeUndefined()
      expect(teamsLaunch.envToDelete).toContain('HTTPS_PROXY')

      // Without per-agent proxy settings, carry explicit terminal proxy state (e.g. custom NO_PROXY / HTTPS_PROXY) to teammates.
      const noAgentProxyStore = partialRuntimeStore({
        getSettings: () => ({
          httpProxyUrl: 'http://127.0.0.1:8080',
          httpProxyBypassRules: 'corp.local'
        })
      })
      const noAgentProxyRuntime = new OrcaRuntimeService(noAgentProxyStore)
      const untouchedLaunch = await noAgentProxyRuntime.prepareClaudeAgentTeamsLeaderForHandle({
        handle: 'term-3',
        baseEnv: { NO_PROXY: 'localhost,127.0.0.1' },
        prepareAuth: true
      })
      expect(untouchedLaunch.env.HTTPS_PROXY).toBeUndefined()
      expect(untouchedLaunch.env.NO_PROXY).toBe('localhost,127.0.0.1')
      expect(untouchedLaunch.envToDelete).toEqual(['no_proxy'])

      // Agent Teams propagates merged agent env keys even when already present in the leader's terminal,
      // keeps MCP relay loopback bypasses when agent settings define NO_PROXY, strips Claude CLI option flags,
      // and withholds host launch settings when includeHostLaunchSettings is false (paired remote callers).
      const claudeBin = join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude')
      writeFileSync(claudeBin, '#!/bin/sh\n', { mode: 0o755 })
      const relayAndFlagsStore = partialRuntimeStore({
        getSettings: () => ({
          agentCmdOverrides: { claude: `"${claudeBin}" --dangerously-skip-permissions` },
          agentDefaultEnv: {
            'claude-agent-teams': {
              ANTHROPIC_AUTH_TOKEN: 'team-secret',
              HTTPS_PROXY: 'http://127.0.0.1:8787',
              NO_PROXY: 'corp.local',
              no_proxy: 'corp.local'
            }
          }
        })
      })
      const relayRuntime = new OrcaRuntimeService(relayAndFlagsStore)
      const relayLaunch = await relayRuntime.prepareClaudeAgentTeamsLeaderForHandle({
        handle: 'term-relay',
        baseEnv: {
          ANTHROPIC_AUTH_TOKEN: 'team-secret',
          [MCP_TOKEN_ENV]: 'relay-tok',
          NO_PROXY: '127.0.0.1,localhost,::1',
          no_proxy: '127.0.0.1,localhost,::1'
        },
        prepareAuth: true
      })
      expect(relayLaunch.command).toBe(claudeBin)
      expect(relayLaunch.prefixArgs).toEqual([])
      expect(relayLaunch.env.ANTHROPIC_AUTH_TOKEN).toBe('team-secret')
      expect(relayLaunch.env.NO_PROXY).toBe('corp.local,127.0.0.1,localhost,::1')
      expect(relayLaunch.env.no_proxy).toBe('corp.local,127.0.0.1,localhost,::1')
      expect(relayLaunch.envToDelete).not.toContain('NO_PROXY')
      expect(relayLaunch.envToDelete).not.toContain('no_proxy')

      const remoteLaunch = await relayRuntime.prepareClaudeAgentTeamsLeaderForHandle({
        handle: 'term-remote',
        baseEnv: {},
        prepareAuth: true,
        includeHostLaunchSettings: false
      })
      expect(remoteLaunch.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
      expect(remoteLaunch.command).toBeUndefined()

      // Both shell-syntax and unrunnable Command overrides fail closed before registering the leader handle.
      for (const invalidOverride of [
        'ANTHROPIC_BASE_URL=http://127.0.0.1:9000 claude',
        `"${join(dir, 'missing-wrapper')}"`
      ]) {
        const brokenStore = partialRuntimeStore({
          getSettings: () => ({
            agentCmdOverrides: { claude: invalidOverride }
          })
        })
        const brokenRuntime = new InspectableRuntimeService(brokenStore)
        await expect(
          brokenRuntime.prepareClaudeAgentTeamsLeaderForHandle({
            handle: 'term-broken',
            baseEnv: {},
            prepareAuth: true
          })
        ).rejects.toThrow(/Settings -> Agents -> Claude Code -> Command/)
        expect(brokenRuntime.holdsAgentTeamsHandle('term-broken')).toBe(false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
