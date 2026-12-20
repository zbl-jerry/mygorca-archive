import type { ClaudeAgentTeamsService } from '../agent-teams/claude-agent-teams-service'
import type { PtySpawnOutcome } from '../../../ipc/pty/spawn/spawn-outcome'
import { PROXY_ENVIRONMENT_KEYS } from '../../../../shared/network/network-proxy'
import {
  overriddenGlobalProxyEnvKeys,
  overlayWithScrubbedProxyEnv
} from '../../agent-session/environment/structured-agent-launch-env'
import { buildRuntimeAgentTeamsLaunchPlan } from './agent-teams-launch-plan'
import {
  CLAUDE_ACCOUNT_PROPAGATED_UPPER_KEYS,
  extractExplicitClaudeAccountEnv,
  extractExplicitProxyEnv
} from './claude-agent-teams-launch-env'
import type { TerminalCreateOptions } from './terminal-create-options'

const ALL_PROXY_UPPER_KEYS = new Set(PROXY_ENVIRONMENT_KEYS.map((key) => key.toUpperCase()))

function definedStringEntries(
  env: Readonly<Record<string, string | undefined>> | undefined
): Record<string, string> {
  if (!env) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

function deleteEnvKeys(
  env: Record<string, string>,
  keys: readonly string[],
  platform: NodeJS.Platform
): void {
  if (platform === 'win32') {
    const upper = new Set(keys.map((key) => key.toUpperCase()))
    for (const existing of Object.keys(env)) {
      if (upper.has(existing.toUpperCase())) {
        delete env[existing]
      }
    }
    return
  }
  for (const key of keys) {
    delete env[key]
  }
}

/** Only the exact allocation belongs to this start until the process accepts it. */
export function terminalCreateTeamAllocation(teams: ClaudeAgentTeamsService) {
  let teamId: string | undefined
  const release = () => {
    if (teamId) {
      teams.releaseTeam(teamId)
      teamId = undefined
    }
  }
  return {
    release,
    prepare: async (
      args: Omit<
        Parameters<typeof buildRuntimeAgentTeamsLaunchPlan>[0],
        'createTeamEnv' | 'baseEnv' | 'launchConfig' | 'command' | 'claudeAgentTeamsSourceCommand'
      > & {
        launchOpts?: Pick<
          TerminalCreateOptions,
          'launchConfig' | 'command' | 'claudeAgentTeamsSourceCommand' | 'envToDelete'
        >
        launchConfig?: TerminalCreateOptions['launchConfig']
        command?: string
        claudeAgentTeamsSourceCommand?: string
        callerEnvToDelete?: readonly string[]
        /** Raw per-pane launch env excluding inherited process.env, so ambient proxies never shadow Settings. */
        explicitEnv?: Record<string, string | undefined>
        /** Optional pre-merged baseEnv override for tests; defaults to `{ ...process.env, ...explicitEnv }`. */
        baseEnv?: Record<string, string | undefined>
      },
      leaderHandle: string
    ) => {
      release()
      const launchConfig = args.launchOpts?.launchConfig ?? args.launchConfig
      const command = args.launchOpts?.command ?? args.command
      const claudeAgentTeamsSourceCommand =
        args.launchOpts?.claudeAgentTeamsSourceCommand ?? args.claudeAgentTeamsSourceCommand
      const callerEnvToDelete = args.launchOpts?.envToDelete ?? args.callerEnvToDelete ?? []
      const rawExplicit = definedStringEntries(args.explicitEnv)
      // Scrub conflicting agentEnv proxy aliases when explicitEnv overrides them, then drop caller-deleted keys.
      const combinedExplicit = overlayWithScrubbedProxyEnv(
        launchConfig?.agentEnv ?? {},
        rawExplicit,
        rawExplicit,
        process.platform
      )
      deleteEnvKeys(combinedExplicit, callerEnvToDelete, process.platform)
      const cleanedAgentEnv = launchConfig?.agentEnv
        ? overlayWithScrubbedProxyEnv(launchConfig.agentEnv, {}, rawExplicit, process.platform)
        : undefined
      if (cleanedAgentEnv) {
        deleteEnvKeys(cleanedAgentEnv, callerEnvToDelete, process.platform)
      }
      const cleanedLaunchConfig =
        launchConfig && cleanedAgentEnv
          ? { ...launchConfig, agentEnv: cleanedAgentEnv }
          : launchConfig
      const explicitProxyEnv = extractExplicitProxyEnv(combinedExplicit)
      const explicitAccountEnv = extractExplicitClaudeAccountEnv(combinedExplicit)
      // Keep leader account-routing keys out of plan.env so saved launchConfig.agentEnv never captures them.
      const nonAccountAgentEnv = Object.fromEntries(
        Object.entries(combinedExplicit).filter(
          ([key]) =>
            Object.hasOwn(cleanedAgentEnv ?? {}, key) &&
            !CLAUDE_ACCOUNT_PROPAGATED_UPPER_KEYS.has(key.toUpperCase())
        )
      )
      const explicitTeamEnv: Record<string, string> = {
        ...nonAccountAgentEnv,
        ...explicitProxyEnv
      }
      const callerProxyDeletions = callerEnvToDelete.filter((key) =>
        ALL_PROXY_UPPER_KEYS.has(key.toUpperCase())
      )
      const proxyEnvToDelete = [
        ...new Set([
          ...overriddenGlobalProxyEnvKeys(explicitProxyEnv, process.env, process.platform),
          ...callerProxyDeletions
        ])
      ]
      const mergedBaseEnv = args.baseEnv ?? { ...process.env, ...args.explicitEnv }
      const built = await buildRuntimeAgentTeamsLaunchPlan({
        launchConfig: cleanedLaunchConfig,
        command,
        claudeAgentTeamsSourceCommand,
        claudeAgentTeamsMode: args.claudeAgentTeamsMode,
        adoptedBeforeLaunch: args.adoptedBeforeLaunch,
        baseEnv: mergedBaseEnv,
        createTeamEnv: (shimDir, shimBin) => {
          const allocation = teams.createLaunchEnv({
            leaderHandle,
            baseEnv: mergedBaseEnv,
            shimDir,
            shimBin,
            ...(Object.keys(explicitTeamEnv).length > 0 ? { extraEnv: explicitTeamEnv } : {}),
            ...(Object.keys(explicitAccountEnv).length > 0
              ? { teamOnlyEnv: explicitAccountEnv }
              : {}),
            ...(proxyEnvToDelete.length > 0 ? { envToDelete: proxyEnvToDelete } : {})
          })
          teamId = allocation.teamId
          return allocation.env
        }
      })
      if (built.plan && proxyEnvToDelete.length > 0) {
        // Keep keys retained in plan.env (e.g. MCP relay loopback NO_PROXY) out of leader deletions.
        const leaderProxyDeletions = proxyEnvToDelete.filter(
          (key) => !Object.hasOwn(built.plan!.env, key)
        )
        if (leaderProxyDeletions.length > 0) {
          return {
            ...built,
            plan: {
              ...built.plan,
              envToDelete: [
                ...new Set([...(built.plan.envToDelete ?? []), ...leaderProxyDeletions])
              ]
            }
          }
        }
      }
      return built
    },
    acceptOutcome: (outcome: PtySpawnOutcome) => {
      if (outcome.kind === 'committed' && !outcome.result.isReattach) {
        teamId = undefined
      }
    },
    acceptFresh: (
      result: Pick<PtySpawnOutcome['result'], 'agentSessionEnsure' | 'stablePaneOwner'>
    ) => {
      if (result.agentSessionEnsure?.disposition !== 'adopted' && !result.stablePaneOwner) {
        teamId = undefined
      }
    }
  }
}
