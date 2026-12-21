import type { SFTPWrapper } from 'ssh2'
import type { AgentHookInstallStatus } from '../../../shared/agent-hook-listener/configuration/agent-hook-types'
import {
  readHooksJsonRemoteWithRaw,
  writeHooksJsonRemote
} from '../../agent-hooks/installation/configuration/hooks-json-remote'
import { writeManagedScriptRemote } from '../../agent-hooks/installation/scripts/managed-script-write-remote'
import { removeClaudeAgentViewRemote } from '../agent-view/agent-view-install'
import { getPosixManagedEventHook } from './claude-managed-event-hook'
import type { ClaudeManagedHookPlan } from './claude-managed-hook-events'
import {
  applyManagedHooks,
  getPosixManagedScriptFileName,
  getRemoteConfigPath,
  type ClaudeCompatibleHookSettings
} from './hook-settings'

const MAX_REMOTE_INSTALL_CAS_ATTEMPTS = 3

function remoteErrorStatus(
  agent: AgentHookInstallStatus['agent'],
  configPath: string,
  detail: string
): AgentHookInstallStatus {
  return {
    agent,
    state: 'error',
    configPath,
    managedHooksPresent: false,
    detail
  }
}

export async function installClaudeHooksRemote(args: {
  sftp: SFTPWrapper
  remoteHome: string
  agent: AgentHookInstallStatus['agent']
  displayName: string
  settings: ClaudeCompatibleHookSettings
  plan: ClaudeManagedHookPlan
  script: string
}): Promise<AgentHookInstallStatus> {
  // Remote hook installation targets POSIX hosts regardless of the client platform.
  const remoteConfigPath = getRemoteConfigPath(args.remoteHome, args.settings)
  const remoteScriptFileName = getPosixManagedScriptFileName(args.settings)
  const remoteScriptPath = `${args.remoteHome.replace(/\/$/, '')}/.orca/agent-hooks/${remoteScriptFileName}`
  try {
    for (let attempt = 0; attempt < MAX_REMOTE_INSTALL_CAS_ATTEMPTS; attempt++) {
      const snapshot = await readHooksJsonRemoteWithRaw(args.sftp, remoteConfigPath)
      if (!snapshot.config) {
        return remoteErrorStatus(
          args.agent,
          remoteConfigPath,
          `Could not parse remote ${args.displayName} settings.json`
        )
      }
      if (attempt === 0) {
        // Publish scripts before settings can reference them.
        await writeManagedScriptRemote(args.sftp, remoteScriptPath, args.script)
      }
      // Settings resolve HOME at runtime; SFTP writes to the discovered remote home.
      const nextConfig = applyManagedHooks(
        snapshot.config,
        (eventName) => getPosixManagedEventHook(eventName, remoteScriptPath),
        remoteScriptFileName,
        args.plan,
        true
      )
      // Remote relays lack the statusline route, and remote account usage cannot be attributed locally.
      const wrote = await writeHooksJsonRemote(args.sftp, remoteConfigPath, nextConfig, {
        computedFrom: snapshot.raw
      })
      if (wrote) {
        if (args.agent === 'claude') {
          await removeClaudeAgentViewRemote(args.sftp, remoteConfigPath).catch((error: unknown) => {
            console.warn('[agent-hooks] Remote Claude agent view migration failed', error)
          })
        }
        return {
          agent: args.agent,
          state: 'installed',
          configPath: remoteConfigPath,
          managedHooksPresent: true,
          detail: null
        }
      }
    }
    return remoteErrorStatus(
      args.agent,
      remoteConfigPath,
      `${remoteConfigPath} kept changing while Orca updated it`
    )
  } catch (err) {
    return remoteErrorStatus(
      args.agent,
      remoteConfigPath,
      err instanceof Error ? err.message : String(err)
    )
  }
}
