import {
  buildConfiguredProxyEnv,
  chromiumBypassRulesToExactTargets
} from '../../../../shared/network/network-proxy'
import { readNetworkProxySettings } from '../../../browser/network/execution-routes/browser-network-proxy-settings-source'
import { withSettingsProxyEnv } from '../../../network/configured-proxy-child-env'
import type { ResolvedCommand } from '../host-routing/wsl-command-resolution'

// Windows CreateProcess caps the whole command line at 32,767 characters.
const MAX_BYPASS_ARGS_CHARS = 24_000

/** Git matches IPv6 hosts literally, so keep the rule spelling and add the canonical one. */
function ipv6Spellings(host: string): string[] {
  if (!host.startsWith('[')) {
    return [host]
  }
  try {
    const canonical = new URL(`http://${host}`).hostname
    return canonical === host ? [host] : [host, canonical]
  } catch {
    return [host]
  }
}

function bypassKeys(settings: Parameters<typeof buildConfiguredProxyEnv>[0]): string[] {
  const keys: string[] = []
  for (const { scheme, host, port } of chromiumBypassRulesToExactTargets(
    settings?.httpProxyBypassRules
  )) {
    const authorities = ipv6Spellings(host).map((spelling) =>
      port ? `${spelling}:${port}` : spelling
    )
    for (const urlScheme of scheme ? [scheme] : ['http', 'https']) {
      for (const authority of authorities) {
        keys.push(`http.${urlScheme}://${authority}.proxy`)
      }
    }
  }
  return keys
}

function existingConfigCount(env: NodeJS.ProcessEnv): number | null {
  const raw = env.GIT_CONFIG_COUNT
  if (raw === undefined) {
    return 0
  }
  return /^\d+$/.test(raw) ? Number(raw) : null
}

/** Git reads per-URL proxies from argv, or from GIT_CONFIG_* when Windows would overflow. */
function buildBypassConfig(
  settings: ReturnType<typeof readNetworkProxySettings>,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): { args: string[]; env: Record<string, string> } {
  if (!buildConfiguredProxyEnv(settings).HTTPS_PROXY) {
    return { args: [], env: {} }
  }
  const keys = bypassKeys(settings)
  const args = keys.flatMap((key) => ['-c', `${key}=`])
  if (platform !== 'win32') {
    return { args, env: {} }
  }
  const size = args.reduce((total, arg) => total + arg.length + 1, 0)
  const start = existingConfigCount(env)
  if (size <= MAX_BYPASS_ARGS_CHARS || start === null) {
    return { args, env: {} }
  }
  const nextEnv: Record<string, string> = { GIT_CONFIG_COUNT: String(start + keys.length) }
  keys.forEach((key, index) => {
    nextEnv[`GIT_CONFIG_KEY_${start + index}`] = key
    nextEnv[`GIT_CONFIG_VALUE_${start + index}`] = ''
  })
  return { args: [], env: nextEnv }
}

/** One Settings read for the child environment and its bypass arguments. */
export function gitProxyEnvironment(
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform
): {
  env: NodeJS.ProcessEnv | undefined
  bypassArgs: string[]
  bypassEnv: Record<string, string>
} {
  const settings = readNetworkProxySettings()
  const config = buildBypassConfig(settings, platform, env ?? process.env)
  const proxied = withSettingsProxyEnv(env, settings, platform)
  return {
    env: proxied && Object.keys(config.env).length > 0 ? { ...proxied, ...config.env } : proxied,
    bypassArgs: config.args,
    bypassEnv: config.env
  }
}

/** Settings bypass rules NO_PROXY widens, as empty per-URL proxies Git matches exactly. */
export function gitProxyBypassConfigArgs(
  settings = readNetworkProxySettings(),
  platform: NodeJS.Platform = process.platform
): string[] {
  return buildBypassConfig(settings, platform, process.env).args
}

/** Adds the per-URL overrides in front of a resolved Git command. */
export function withBypassArgs(
  command: ResolvedCommand,
  bypass: readonly string[]
): ResolvedCommand {
  return bypass.length > 0 ? { ...command, args: [...bypass, ...command.args] } : command
}

/** Null for WSL, whose guest cannot reach this computer's proxy. */
export function gitProxyFor(
  env: NodeJS.ProcessEnv | undefined,
  wsl: unknown
): ReturnType<typeof gitProxyEnvironment> | null {
  return wsl ? null : gitProxyEnvironment(env)
}
