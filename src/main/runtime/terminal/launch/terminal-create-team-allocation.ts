import type { ClaudeAgentTeamsService } from '../agent-teams/claude-agent-teams-service'
import type { PtySpawnOutcome } from '../../../ipc/pty/spawn/spawn-outcome'
import { overriddenGlobalProxyEnvKeys } from '../../agent-session/environment/structured-agent-launch-env'
import { buildRuntimeAgentTeamsLaunchPlan } from './agent-teams-launch-plan'
import { extractExplicitProxyEnv } from './claude-agent-teams-launch-env'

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
    prepare: (
      args: Omit<Parameters<typeof buildRuntimeAgentTeamsLaunchPlan>[0], 'createTeamEnv'>,
      leaderHandle: string
    ) => {
      release()
      const explicitProxyEnv = extractExplicitProxyEnv(args.baseEnv ?? args.launchConfig?.agentEnv)
      const proxyEnvToDelete = overriddenGlobalProxyEnvKeys(
        explicitProxyEnv,
        process.env,
        process.platform
      )
      const mergedBaseEnv = { ...process.env, ...args.baseEnv }
      return buildRuntimeAgentTeamsLaunchPlan({
        ...args,
        baseEnv: mergedBaseEnv,
        createTeamEnv: (shimDir, shimBin) => {
          const allocation = teams.createLaunchEnv({
            leaderHandle,
            baseEnv: mergedBaseEnv,
            shimDir,
            shimBin,
            ...(Object.keys(explicitProxyEnv).length > 0 ? { extraEnv: explicitProxyEnv } : {}),
            ...(proxyEnvToDelete.length > 0 ? { envToDelete: proxyEnvToDelete } : {})
          })
          teamId = allocation.teamId
          return allocation.env
        }
      })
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
