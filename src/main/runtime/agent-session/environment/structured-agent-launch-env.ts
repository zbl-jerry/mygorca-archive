import {
  buildConfiguredProxyEnv,
  PROXY_ENVIRONMENT_KEYS,
  type NetworkProxySettings
} from '../../../../shared/network/network-proxy'
import { isTuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import { resolveTuiAgentLaunchEnv } from '../../../../shared/agent-launch/choices/tui-agent-launch-defaults'
import { overlayEnvironmentVariables } from '../../../../shared/shell/launch/environment-overlay'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'

export type StructuredAgentLaunchEnvSettings = Pick<
  GlobalSettings,
  'agentDefaultEnv' | 'httpProxyUrl' | 'httpProxyBypassRules'
>

const HTTP_PROXY_UPPER_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY'])
const ALL_PROXY_UPPER_KEYS = new Set(PROXY_ENVIRONMENT_KEYS.map((key) => key.toUpperCase()))

function replacedProxyUpperKeys(
  overrides: readonly (Readonly<Record<string, string | undefined>> | undefined)[]
): Set<string> {
  const presentUpper = new Set<string>()
  for (const env of overrides) {
    if (!env) {
      continue
    }
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) {
        presentUpper.add(key.toUpperCase())
      }
    }
  }
  // Only HTTP(S) proxy overrides replace the entire proxy family; ALL_PROXY-only or NO_PROXY-only
  // overrides drop only their own spellings so clients that ignore ALL_PROXY keep global HTTP(S) proxy.
  for (const key of presentUpper) {
    if (HTTP_PROXY_UPPER_KEYS.has(key)) {
      return ALL_PROXY_UPPER_KEYS
    }
  }
  return new Set([...presentUpper].filter((key) => ALL_PROXY_UPPER_KEYS.has(key)))
}

/** Global/inherited proxy keys shadowed by `override`, including mixed-case Windows keys in `inheritedEnv`. */
export function overriddenGlobalProxyEnvKeys(
  override: Readonly<Record<string, string | undefined>> | undefined,
  inheritedEnv?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (!override) {
    return []
  }
  const targetUpper = replacedProxyUpperKeys([override])
  if (targetUpper.size === 0) {
    return []
  }
  const presentExact = new Set(
    Object.entries(override)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key)
  )
  const keys = new Set<string>()
  for (const candidate of PROXY_ENVIRONMENT_KEYS) {
    if (targetUpper.has(candidate.toUpperCase()) && !presentExact.has(candidate)) {
      keys.add(candidate)
    }
  }
  if (platform === 'win32' && inheritedEnv) {
    for (const existing of Object.keys(inheritedEnv)) {
      if (targetUpper.has(existing.toUpperCase()) && !presentExact.has(existing)) {
        keys.add(existing)
      }
    }
  }
  return [...keys]
}

/** Deletes conflicting inherited proxy aliases from `target` before overlaying `override`. */
export function scrubOverriddenProxyEnv(
  target: Record<string, string | undefined>,
  override: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform = process.platform
): void {
  for (const key of overriddenGlobalProxyEnvKeys(override, target, platform)) {
    delete target[key]
  }
}

/** The configured proxy minus global vars replaced by an override: an HTTP(S) proxy override drops
 * all global proxy vars, while ALL_PROXY-only or NO_PROXY-only overrides drop only their own keys. */
export function configuredProxyEnvUnder(
  settings: NetworkProxySettings | null | undefined,
  overrides: readonly (Readonly<Record<string, string | undefined>> | undefined)[]
): Record<string, string> {
  const droppedUpper = replacedProxyUpperKeys(overrides)
  if (droppedUpper.size === ALL_PROXY_UPPER_KEYS.size) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(buildConfiguredProxyEnv(settings)).filter(
      ([key]) => !droppedUpper.has(key.toUpperCase())
    )
  )
}

/** Raw user-configured `agentDefaultEnv[agent]` entries only, excluding Orca permission defaults. */
export function readExplicitAgentDefaultEnv(
  agent: string,
  settings: Partial<Pick<GlobalSettings, 'agentDefaultEnv'>> | null | undefined
): Record<string, string> {
  const configured = settings?.agentDefaultEnv
  const value: unknown = configured && Object.getOwnPropertyDescriptor(configured, agent)?.value
  if (!value || typeof value !== 'object') {
    return {}
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

/** Overlay `overlay` onto a copy of `base`, scrubbing inherited proxy aliases replaced by `override`. */
export function overlayWithScrubbedProxyEnv(
  base: Readonly<Record<string, string>>,
  overlay: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string | undefined>> | undefined = overlay,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const cleaned: Record<string, string> = { ...base }
  scrubOverriddenProxyEnv(cleaned, override, platform)
  return overlayEnvironmentVariables(cleaned, overlay, platform)
}

/** Apply global configured proxy to a PTY host env while honoring explicit agent proxy overrides. */
export function applyPtyConfiguredProxyEnv(
  baseEnv: Record<string, string>,
  settings: NetworkProxySettings | null | undefined,
  explicitEnv: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform = process.platform
): void {
  if (explicitEnv) {
    scrubOverriddenProxyEnv(baseEnv, explicitEnv, platform)
  }
  Object.assign(baseEnv, configuredProxyEnvUnder(settings, [explicitEnv]))
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      if (ALL_PROXY_UPPER_KEYS.has(key.toUpperCase())) {
        baseEnv[key] = value
      }
    }
  }
}

/** Keep pushed CODEX_HOME only on Codex's own overlay; other chats get it at spawn composition. */
export function scopeHostAccountLaunchEnv(
  agent: string,
  accountEnv: Readonly<Record<string, string>>
): Readonly<Record<string, string>> {
  if (agent === 'codex' || !Object.hasOwn(accountEnv, 'CODEX_HOME')) {
    return accountEnv
  }
  const { CODEX_HOME: _omitted, ...scoped } = accountEnv
  return scoped
}

/** The settings overlay with the host's account overlay for `agent` on top: the configured proxy, as
 * terminals get it, under the agent's own env and account. */
export function structuredAgentLaunchEnv(
  agent: string,
  settings: Partial<StructuredAgentLaunchEnvSettings>,
  accountEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const agentEnv = isTuiAgent(agent) ? resolveTuiAgentLaunchEnv(agent, settings) : {}
  const scopedAccountEnv = scopeHostAccountLaunchEnv(agent, accountEnv)
  return overlayEnvironmentVariables(
    overlayEnvironmentVariables(
      configuredProxyEnvUnder(settings, [agentEnv, scopedAccountEnv]),
      agentEnv,
      platform
    ),
    scopedAccountEnv,
    platform
  )
}

/** The same overlay for a launch that has no account binding yet. */
export function structuredAgentSettingsEnv(
  agent: string,
  settings: Partial<StructuredAgentLaunchEnvSettings>,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  return structuredAgentLaunchEnv(agent, settings, {}, platform)
}
