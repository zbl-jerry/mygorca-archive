import type { ClaudeAgentTeamsService } from '../agent-teams/claude-agent-teams-service'
import type { PtySpawnOutcome } from '../../../ipc/pty/spawn/spawn-outcome'
import { overriddenGlobalProxyEnvKeys } from '../../agent-session/environment/structured-agent-launch-env'
import { buildRuntimeAgentTeamsLaunchPlan } from './agent-teams-launch-plan'
import {
  extractExplicitClaudeAccountEnv,
  extractExplicitProxyEnv
} from './claude-agent-teams-launch-env'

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
        'createTeamEnv' | 'baseEnv'
      > & {
        /** Raw per-pane launch env excluding inherited process.env, so ambient proxies never shadow Settings. */
        explicitEnv?: Record<string, string | undefined>
        /** Optional pre-merged baseEnv override for tests; defaults to `{ ...process.env, ...explicitEnv }`. */
        baseEnv?: Record<string, string | undefined>
      },
      leaderHandle: string
    ) => {
      release()
      const explicitProxyEnv = extractExplicitProxyEnv({
        ...args.launchConfig?.agentEnv,
        ...args.explicitEnv
      })
      const explicitTeamEnv: Record<string, string> = {
        ...args.launchConfig?.agentEnv,
        ...explicitProxyEnv,
        ...extractExplicitClaudeAccountEnv(args.explicitEnv)
      }
      const proxyEnvToDelete = overriddenGlobalProxyEnvKeys(
        explicitProxyEnv,
        process.env,
        process.platform
      )
      const mergedBaseEnv = args.baseEnv ?? { ...process.env, ...args.explicitEnv }
      const built = await buildRuntimeAgentTeamsLaunchPlan({
        ...args,
        baseEnv: mergedBaseEnv,
        createTeamEnv: (shimDir, shimBin) => {
          const allocation = teams.createLaunchEnv({
            leaderHandle,
            baseEnv: mergedBaseEnv,
            shimDir,
            shimBin,
            ...(Object.keys(explicitTeamEnv).length > 0 ? { extraEnv: explicitTeamEnv } : {}),
            ...(proxyEnvToDelete.length > 0 ? { envToDelete: proxyEnvToDelete } : {})
          })
          teamId = allocation.teamId
          return allocation.env
        }
      })
      if (built.plan && proxyEnvToDelete.length > 0) {
        return {
          ...built,
          plan: {
            ...built.plan,
            envToDelete: [...new Set([...(built.plan.envToDelete ?? []), ...proxyEnvToDelete])]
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
