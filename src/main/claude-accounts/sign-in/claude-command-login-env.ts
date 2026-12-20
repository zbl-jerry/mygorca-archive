import { quotePosixShell } from '../../../shared/shell/launch/shell-argument-quoting'
import { overlayEnvironmentVariables } from '../../../shared/shell/launch/environment-overlay'
import {
  PROXY_ENVIRONMENT_KEYS,
  type NetworkProxySettings
} from '../../../shared/network/network-proxy'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { isAgentSessionPreSpawnError } from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-errors'
import { resolveStructuredAgentCommandAsync } from '../../native-chat/agent-launch/structured-agent-command-resolution'
import {
  configuredProxyEnvUnder,
  readExplicitAgentDefaultEnv,
  scrubOverriddenProxyEnv
} from '../../runtime/agent-session/environment/structured-agent-launch-env'
import type { ClaudeCommandOptions } from './claude-command-process'

export type HostClaudeInvocation = {
  command: string
  prefixArgs: string[]
  isExplicitOverride: boolean
}

export type ClaudeLoginSettings = NetworkProxySettings &
  Partial<Pick<GlobalSettings, 'agentCmdOverrides' | 'agentDefaultEnv'>>

// Allowlist only transport/PATH variables so gateway API keys or provider flags never hijack OAuth sign-in.
const CLAUDE_LOGIN_ALLOWED_UPPER_ENV_KEYS = new Set([
  ...PROXY_ENVIRONMENT_KEYS.map((key) => key.toUpperCase()),
  'PATH',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR'
])

export function pickClaudeLoginAgentEnv(
  agentEnv: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  if (!agentEnv) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(agentEnv).filter(([key]) =>
      CLAUDE_LOGIN_ALLOWED_UPPER_ENV_KEYS.has(key.toUpperCase())
    )
  )
}

export function buildClaudeLoginCommandOptions(
  settings: ClaudeLoginSettings,
  options?: ClaudeCommandOptions
): ClaudeCommandOptions {
  const { httpProxyUrl, httpProxyBypassRules } = settings
  const agentCommandOverride = settings.agentCmdOverrides?.claude
  const agentEnv = pickClaudeLoginAgentEnv(readExplicitAgentDefaultEnv('claude', settings))
  return {
    ...options,
    networkProxySettings: { httpProxyUrl, httpProxyBypassRules },
    ...(agentCommandOverride?.trim() ? { agentCommandOverride } : {}),
    ...(Object.keys(agentEnv).length > 0 ? { agentEnv } : {})
  }
}

export function formatClaudeCommandOverrideError(error: unknown): unknown {
  if (isAgentSessionPreSpawnError(error) && error.reason === 'agentCommandNotRunnable') {
    return new Error(
      `${error.message}. Update Settings -> Agents -> Claude Code -> Command to a runnable executable name or absolute path (optional arguments allowed; shell syntax like VAR=... or $VAR and relative paths are not supported), or clear it to use stock claude.`
    )
  }
  return error
}

export async function resolveClaudeCommandOverrideAsync(
  override: string,
  agentEnv: Readonly<Record<string, string>> | undefined
): Promise<HostClaudeInvocation> {
  const safeAgentEnv = pickClaudeLoginAgentEnv(agentEnv)
  // Fail closed: any non-empty Command override must resolve as a runnable program instead of silently running stock claude.
  const resolved = await resolveStructuredAgentCommandAsync('claude', {
    agentCmdOverrides: { claude: override },
    ...(Object.keys(safeAgentEnv).length > 0 ? { agentDefaultEnv: { claude: safeAgentEnv } } : {})
  }).catch((error: unknown) => {
    throw formatClaudeCommandOverrideError(error)
  })
  return {
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    isExplicitOverride: true
  }
}

// Match account terminals; the token exchange after the browser callback needs the configured proxy and transport env.
export function claudeHostLoginEnv(
  inheritedEnv: NodeJS.ProcessEnv,
  configDir: string,
  browser: string | undefined,
  networkProxySettings: NetworkProxySettings | undefined,
  agentEnv: Readonly<Record<string, string>> | undefined
): NodeJS.ProcessEnv {
  const safeAgentEnv = pickClaudeLoginAgentEnv(agentEnv)
  const hasAgentEnv = Object.keys(safeAgentEnv).length > 0
  const base = { ...inheritedEnv }
  if (hasAgentEnv) {
    scrubOverriddenProxyEnv(base, safeAgentEnv, process.platform)
  }
  const proxyEnv = configuredProxyEnvUnder(networkProxySettings, [
    hasAgentEnv ? safeAgentEnv : undefined
  ])
  const agentOverlay = overlayEnvironmentVariables(proxyEnv, safeAgentEnv, process.platform)
  const overrides = overlayEnvironmentVariables(
    agentOverlay,
    {
      CLAUDE_CONFIG_DIR: configDir,
      ...(browser ? { BROWSER: browser } : {})
    },
    process.platform
  )
  return overlayEnvironmentVariables(base, overrides, process.platform)
}

export function wslClaudeCommand(
  linuxPath: string,
  args: string[],
  browser: string | undefined
): string {
  const claude = `claude ${args.map(quotePosixShell).join(' ')}`
  const configDir = `CLAUDE_CONFIG_DIR=${quotePosixShell(linuxPath)}`
  if (!browser) {
    return `exec env ${configDir} ${claude}`
  }
  // WSL share writes lack execute permission; attempt chmod without blocking login on failure.
  const helper = quotePosixShell(browser)
  return `chmod 700 ${helper}; exec env ${configDir} BROWSER=${helper} ${claude}`
}
