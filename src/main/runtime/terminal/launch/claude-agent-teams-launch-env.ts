import { PROXY_ENVIRONMENT_KEYS } from '../../../../shared/network/network-proxy'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import { overlayEnvironmentVariables } from '../../../../shared/shell/launch/environment-overlay'
import { applyClaudeLaunchPreparation } from '../../../claude-accounts/runtime-auth/environment'
import type { ClaudeRuntimeAuthPreparation } from '../../../claude-accounts/runtime-auth/runtime-auth-types'
import { formatClaudeCommandOverrideError } from '../../../claude-accounts/sign-in/claude-command-login-env'
import { teammateMcpRelayEnv } from '../../../mcp-servers/terminal/agent-teams-teammate-mcp-env'
import { resolveStructuredAgentCommandAsync } from '../../../native-chat/agent-launch/structured-agent-command-resolution'
import {
  overriddenGlobalProxyEnvKeys,
  overlayWithScrubbedProxyEnv,
  readExplicitAgentDefaultEnv
} from '../../agent-session/environment/structured-agent-launch-env'

const ALL_PROXY_UPPER_KEYS = new Set(PROXY_ENVIRONMENT_KEYS.map((key) => key.toUpperCase()))

export type ClaudeAgentTeamsLaunchSettings = Partial<
  Pick<
    GlobalSettings,
    'agentCmdOverrides' | 'agentDefaultEnv' | 'httpProxyUrl' | 'httpProxyBypassRules'
  >
>

function hasKey(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform
): boolean {
  if (platform !== 'win32') {
    return env[name] !== undefined
  }
  const upper = name.toUpperCase()
  return Object.entries(env).some(
    ([key, value]) => value !== undefined && key.toUpperCase() === upper
  )
}

/** Extracts explicit proxy-family variables from a leader's launch env for teammate propagation. */
export function extractExplicitProxyEnv(
  env: Readonly<Record<string, string | undefined>> | undefined
): Record<string, string> {
  if (!env) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && ALL_PROXY_UPPER_KEYS.has(entry[0].toUpperCase())
    )
  )
}

/** Resolves `claude-agent-teams` env (falling back to `claude`), proxy scrub keys, and runnable command override. */
export async function prepareClaudeAgentTeamsSettingsAndCommand(args: {
  settings: ClaudeAgentTeamsLaunchSettings
  terminalEnv: Readonly<Record<string, string | undefined>>
  pathEnv: string | undefined
  platform?: NodeJS.Platform
}): Promise<{
  settingsEnv: Record<string, string>
  proxyEnvToDelete: string[]
  commandOverride: { command: string; prefixArgs: string[] } | null
}> {
  const platform = args.platform ?? process.platform
  const claudeEnv = readExplicitAgentDefaultEnv('claude', args.settings)
  const teamsEnv = readExplicitAgentDefaultEnv('claude-agent-teams', args.settings)
  const mergedAgentEnv = overlayWithScrubbedProxyEnv(claudeEnv, teamsEnv, teamsEnv, platform)
  const proxyEnvToDelete = overriddenGlobalProxyEnvKeys(mergedAgentEnv, args.terminalEnv, platform)
  // Leave terminal proxy state untouched when neither agent config sets a proxy (preserves manual unset/NO_PROXY).
  const settingsEnv = Object.fromEntries(
    Object.entries(mergedAgentEnv).filter(([key]) => {
      // Proxy keys from agent settings replace global/inherited proxies; other keys preserve explicit terminal exports.
      return ALL_PROXY_UPPER_KEYS.has(key.toUpperCase()) || !hasKey(args.terminalEnv, key, platform)
    })
  )
  const override = args.settings.agentCmdOverrides?.claude?.trim() ?? ''
  // Fail closed: any non-empty Command override must resolve as a runnable program instead of silently running stock claude.
  const commandOverride = override
    ? await resolveStructuredAgentCommandAsync('claude', args.settings, {
        pathEnv: settingsEnv.PATH ?? settingsEnv.Path ?? args.pathEnv
      }).catch((error: unknown) => {
        throw formatClaudeCommandOverrideError(error)
      })
    : null
  return {
    settingsEnv,
    proxyEnvToDelete,
    commandOverride: commandOverride
      ? { command: commandOverride.command, prefixArgs: commandOverride.prefixArgs }
      : null
  }
}

/** Assembles leader baseEnv, teammate extraEnv, envToDelete, and runnable command override before team registration. */
export async function prepareClaudeAgentTeamsLeaderLaunch(args: {
  baseEnv?: Record<string, string>
  settings?: ClaudeAgentTeamsLaunchSettings
  prepareAuth?: () => Promise<ClaudeRuntimeAuthPreparation | null>
}): Promise<{
  baseEnv: Record<string, string | undefined>
  extraEnv: Record<string, string>
  envToDelete: string[]
  commandOverride: { command: string; prefixArgs: string[] } | null
}> {
  const rawBaseEnv: Record<string, string | undefined> = { ...process.env, ...args.baseEnv }
  const preparedSettings = args.settings
    ? await prepareClaudeAgentTeamsSettingsAndCommand({
        settings: args.settings,
        terminalEnv: args.baseEnv ?? rawBaseEnv,
        pathEnv: rawBaseEnv.PATH ?? rawBaseEnv.Path
      })
    : null
  const mcpRelayKeys = new Set(Object.keys(teammateMcpRelayEnv(rawBaseEnv)))
  const nativeExplicitProxy = !preparedSettings ? extractExplicitProxyEnv(args.baseEnv) : {}
  const proxyEnvToDelete = (
    preparedSettings
      ? preparedSettings.proxyEnvToDelete
      : overriddenGlobalProxyEnvKeys(nativeExplicitProxy, process.env, process.platform)
  ).filter((key) => !mcpRelayKeys.has(key))
  for (const key of proxyEnvToDelete) {
    delete rawBaseEnv[key]
  }
  const baseEnv: Record<string, string | undefined> = preparedSettings
    ? overlayEnvironmentVariables(rawBaseEnv, preparedSettings.settingsEnv, process.platform)
    : rawBaseEnv
  const auth = args.prepareAuth ? await args.prepareAuth() : null
  const authEnvToDelete = auth ? applyClaudeLaunchPreparation(baseEnv, auth) : []
  const envToDelete = [...new Set([...proxyEnvToDelete, ...authEnvToDelete])]
  const scrubbedSettingsEnv = preparedSettings
    ? { ...preparedSettings.settingsEnv }
    : nativeExplicitProxy
  for (const key of authEnvToDelete) {
    delete scrubbedSettingsEnv[key]
  }
  return {
    baseEnv,
    extraEnv: { ...scrubbedSettingsEnv, ...(auth ? auth.envPatch : {}) },
    envToDelete,
    commandOverride: preparedSettings?.commandOverride ?? null
  }
}
