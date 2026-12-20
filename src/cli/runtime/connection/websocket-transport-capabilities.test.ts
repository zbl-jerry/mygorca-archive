import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BOTS_CHAT_TREE_CONNECTOR_ORIGINS_CAPABILITY,
  BOTS_ITEM_WAITING_CAPABILITY
} from '../../../shared/bot-runtime-capabilities'
import {
  PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY,
  STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY
} from '../../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import {
  CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
  STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY
} from '../../../shared/agent-session/capabilities/agent-session-runtime-capabilities'
import {
  deriveSharedKey,
  generateKeyPair,
  publicKeyFromBase64,
  publicKeyToBase64
} from '../../../shared/remote-runtime/e2ee/node/e2ee-crypto'
import { NODE_PAIRED_E2EE_PRIMITIVES } from '../../../shared/remote-runtime/e2ee/node/paired-e2ee-node-primitives'
import { createPairedE2EELegacyChannel } from '../../../shared/remote-runtime/e2ee/paired-e2ee-client-handshake'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import {
  CLI_CLIENT_CAPABILITIES,
  sendWebSocketRequest,
  sendWebSocketRequestWithStatusPreflight
} from './websocket-transport'

const servers: WebSocketServer[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const client of server.clients) {
            client.terminate()
          }
          server.close(() => resolve())
        })
    )
  )
})

async function openPairedCapabilityProbeServer(): Promise<{
  connection: PairedRuntimeConnection
  lastCapabilities: () => string[]
}> {
  const hostKeys = generateKeyPair()
  let recordedCapabilities: string[] = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  servers.push(server)
  await once(server, 'listening')

  server.on('connection', (socket) => {
    let channel: ReturnType<typeof createPairedE2EELegacyChannel> | null = null
    let authenticated = false
    socket.on('message', (raw) => {
      const text = raw.toString()
      if (!channel) {
        const hello: unknown = JSON.parse(text)
        if (typeof hello === 'object' && hello !== null && 'v' in hello && hello.v === 2) {
          socket.close(4001, 'legacy-only-probe')
          return
        }
        const clientKey =
          typeof hello === 'object' &&
          hello !== null &&
          'publicKeyB64' in hello &&
          typeof hello.publicKeyB64 === 'string'
            ? hello.publicKeyB64
            : ''
        channel = createPairedE2EELegacyChannel(
          NODE_PAIRED_E2EE_PRIMITIVES,
          deriveSharedKey(hostKeys.secretKey, publicKeyFromBase64(clientKey))
        )
        socket.send(JSON.stringify({ type: 'e2ee_ready' }))
        return
      }
      const plaintext = channel.openText(text)
      if (!plaintext) {
        socket.close(1008, 'bad-frame')
        return
      }
      const payload: unknown = JSON.parse(plaintext)
      if (!authenticated) {
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'clientCapabilities' in payload &&
          Array.isArray(payload.clientCapabilities)
        ) {
          recordedCapabilities = payload.clientCapabilities.filter(
            (entry): entry is string => typeof entry === 'string'
          )
        }
        authenticated = true
        socket.send(channel.sealText(JSON.stringify({ type: 'e2ee_authenticated' })))
        return
      }
      const id =
        typeof payload === 'object' &&
        payload !== null &&
        'id' in payload &&
        typeof payload.id === 'string'
          ? payload.id
          : 'req'
      socket.send(
        channel.sealText(
          JSON.stringify({
            id,
            ok: true,
            result: { runtimeId: 'rt-probe', graphStatus: 'ready', capabilities: [] },
            _meta: { runtimeId: 'rt-probe' }
          })
        )
      )
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP WebSocket listener address')
  }
  return {
    connection: {
      endpoint: `ws://127.0.0.1:${address.port}`,
      hostPublicKeyB64: publicKeyToBase64(hostKeys.publicKey),
      credential: { kind: 'token', deviceToken: 'paired-cli-token' }
    },
    lastCapabilities: () => recordedCapabilities
  }
}

describe('the paired CLI', () => {
  // Without it a paired host prints Waiting items as in_progress, and the agent is misled.
  it('reads Waiting items', () => {
    expect(CLI_CLIENT_CAPABILITIES).toContain(BOTS_ITEM_WAITING_CAPABILITY)
  })

  it('declares support for connector chat origins', () => {
    expect(CLI_CLIENT_CAPABILITIES).toContain(BOTS_CHAT_TREE_CONNECTOR_ORIGINS_CAPABILITY)
  })

  it('negotiates structured chat capabilities on agent.launch and agent.launchReplay without widening unrelated RPCs', async () => {
    const probe = await openPairedCapabilityProbeServer()

    await sendWebSocketRequest(
      probe.connection,
      'agent.launchReplay',
      { agent: 'antigravity', surface: 'chat', target: { kind: 'existing', worktree: 'id:wt-1' } },
      5_000
    )
    expect(probe.lastCapabilities()).toEqual(
      expect.arrayContaining([
        STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
        CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
        STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
        PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY
      ])
    )

    await sendWebSocketRequestWithStatusPreflight(
      probe.connection,
      'agent.launch',
      { agent: 'antigravity', target: { kind: 'existing', worktree: 'id:wt-1' } },
      5_000,
      () => {}
    )
    expect(probe.lastCapabilities()).toEqual(
      expect.arrayContaining([
        STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
        CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
        STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
        PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY
      ])
    )

    await sendWebSocketRequest(probe.connection, 'worktree.list', {}, 5_000)
    expect(probe.lastCapabilities()).not.toContain(STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY)
    expect(probe.lastCapabilities()).not.toContain(
      STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY
    )
  })
})
