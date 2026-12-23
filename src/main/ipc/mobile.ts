import { pairingUnavailable } from '../runtime/rpc/server/runtime-rpc-pairing-types'
import { formatDeviceKeyFingerprint } from '../runtime/rpc/server/pairing/device-key-fingerprint'
import { usesLegacyE2EE } from '../runtime/rpc/server/pairing/device-sighting'
import { app, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type { IpcHandleRegistrar } from './lazy-ipc-handle-group'
import type { RuntimeAccessGrant } from '../../shared/remote-runtime/host-catalog/runtime-access-grants'
import type { MobilePairingConnectionMode } from '../../shared/remote-runtime/pairing/mobile-pairing-connection-mode'
import type { RuntimePairingReach } from '../../shared/remote-runtime/pairing/runtime-pairing-reach'
import {
  isPairedMobileDevice,
  isSupersededMobileTokenRow,
  type DeviceEntry
} from '../runtime/rpc/server/pairing/device-entry'
import {
  requestMobilePairingOffer,
  requestRuntimePairingOffer
} from '../runtime/rpc/server/pairing/pairing-offer-requests'
import {
  getPairingNetworkInterfaces,
  type DefaultRouteInterfaceLookup,
  type NetworkInterface
} from '../runtime/rpc/server/pairing/network/pairing-network-interfaces'
import type { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import type { MobileRelayStatusDetail } from '../../shared/remote-runtime/relay/mobile-relay-status'
import {
  encodeMobilePairingQr,
  type MobilePairingQrResult
} from '../runtime/rpc/server/pairing/mobile-pairing-qr'
import { usesOlderPairingMethod } from '../runtime/rpc/server/pairing/pairing-ticket-exchange'
import {
  MOBILE_PAIRING_OFFER_TTL_MS,
  RUNTIME_PAIRING_OFFER_TTL_MS
} from '../runtime/rpc/server/pairing/pairing-offer-expiry'
import { getWindowsDefaultRouteInterfaceNames } from '../runtime/rpc/server/pairing/network/windows-default-route-interfaces'
import {
  getWebSocketPort,
  inspectWindowsMobileFirewall,
  repairWindowsMobileFirewall,
  type WindowsMobileFirewallEnvironment
} from '../runtime/rpc/server/pairing/network/windows-mobile-firewall'

function toRuntimeAccessGrant(
  device: DeviceEntry,
  devices: readonly DeviceEntry[]
): RuntimeAccessGrant {
  return {
    deviceId: device.deviceId,
    name: device.name,
    createdAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt > 0 ? device.lastSeenAt : null,
    usesLegacyEncryption: usesLegacyE2EE(device),
    ...(usesOlderPairingMethod(device, devices) ? { olderPairingMethod: true as const } : {})
  }
}

type MobileQrOffer = ReturnType<typeof requestMobilePairingOffer>
type MobileQrRequest = {
  address?: string
  connectionMode?: MobilePairingConnectionMode
  /** Relay only: false advertises no direct address, so the listener stays on loopback. */
  localPath?: boolean
  rotate?: boolean
}

export type MobileHandlerDependencies = {
  firewallEnvironment?: WindowsMobileFirewallEnvironment
  openWindowsNetworkSettings?: () => Promise<void>
  getRelayStatus?: () => MobileRelayStatusDetail
  consumePendingUnpairedDeviceAuthFailure?: (webContentsId: number) => boolean
  encodePairingQr?: (pairingUrl: string) => Promise<MobilePairingQrResult>
  getDefaultRouteInterfaceNames?: DefaultRouteInterfaceLookup
}

export function registerMobileHandlers(
  rpcServer: OrcaRuntimeRpcServer,
  dependencies: MobileHandlerDependencies = {},
  ipc: IpcHandleRegistrar = ipcMain
): void {
  const firewallEnvironment = dependencies.firewallEnvironment ?? {
    platform: process.platform,
    isPackaged: app.isPackaged,
    executablePath: process.execPath,
    systemRoot: process.env.SystemRoot
  }
  const getDefaultRouteInterfaceNames =
    dependencies.getDefaultRouteInterfaceNames ?? getWindowsDefaultRouteInterfaceNames
  ipc.handle(
    'mobile:listNetworkInterfaces',
    async (): Promise<{ interfaces: NetworkInterface[] }> => ({
      interfaces: await getPairingNetworkInterfaces(
        rpcServer.getNetworkExposureBindHost(),
        getDefaultRouteInterfaceNames
      )
    })
  )

  let mobileChoice = 0
  let pendingRotation: (MobileQrRequest & { request: MobileQrOffer }) | undefined
  let lastMobileOffer: string | undefined
  ipc.handle('mobile:getPairingQR', async (_event, args?: MobileQrRequest) => {
    // A second window can join a pending rotation, or choose a different address.
    const shared =
      pendingRotation &&
      pendingRotation.address === args?.address &&
      pendingRotation.connectionMode === args?.connectionMode &&
      pendingRotation.localPath === args?.localPath
        ? pendingRotation.request
        : undefined
    if (!shared && (args?.rotate || pendingRotation)) {
      pendingRotation = undefined
      mobileChoice++
    }
    const choice = mobileChoice
    const request =
      shared ??
      requestMobilePairingOffer(
        rpcServer,
        {
          address: args?.address,
          connectionMode: args?.connectionMode,
          localPath: args?.localPath,
          isCurrent: () => choice === mobileChoice,
          rotate: args?.rotate,
          offerTtlMs: MOBILE_PAIRING_OFFER_TTL_MS
        },
        getDefaultRouteInterfaceNames
      )
    if (args?.rotate && !shared) {
      pendingRotation = { ...args, request }
      const clear = () => {
        if (pendingRotation?.request === request) {
          pendingRotation = undefined
        }
      }
      void request.then(clear, clear)
    }
    const offer = await request
    if (offer.available) {
      lastMobileOffer = offer.deviceId
    } else if (
      lastMobileOffer &&
      choice === mobileChoice &&
      args?.rotate &&
      args.connectionMode === 'local-only' &&
      offer.reason === 'invalid_advertised_endpoint'
    ) {
      // With no replacement LAN address, rotation never reached the registry.
      rpcServer.discardPendingMobilePairingDevice(lastMobileOffer)
    }
    if (!offer.available) {
      if (
        args?.connectionMode === 'local-only' &&
        offer.relayFailure?.code === 'relay_request_superseded'
      ) {
        return pairingUnavailable(
          'invalid_advertised_endpoint',
          'A newer connection choice replaced this pairing request.'
        )
      }
      return offer
    }

    const qr = await (dependencies.encodePairingQr ?? encodeMobilePairingQr)(offer.pairingUrl)

    return {
      available: true as const,
      qrDataUrl: qr.ok ? qr.qrDataUrl : null,
      qrSize: qr.ok ? qr.qrSize : null,
      ...(!qr.ok ? { qrError: qr.reason } : {}),
      pairingUrl: offer.pairingUrl,
      endpoint: offer.endpoint,
      deviceId: offer.deviceId,
      connectionMode: offer.connectionMode,
      expiresAt: offer.offerExpiresAt
    }
  })

  ipc.handle(
    'mobile:getRuntimePairingUrl',
    async (_event, args?: { address?: string; rotate?: boolean; reach?: RuntimePairingReach }) => {
      const direct = await requestRuntimePairingOffer(
        rpcServer,
        {
          address: args?.address,
          rotate: args?.rotate,
          reach: args?.reach,
          offerTtlMs: RUNTIME_PAIRING_OFFER_TTL_MS
        },
        getDefaultRouteInterfaceNames
      )
      const offer = direct.available ? await rpcServer.withTestRelayInvite(direct) : direct
      if (!offer.available) {
        // Preserve actionable widening failure guidance rather than generic unavailability.
        return offer.reason === 'network_exposure_failed'
          ? { available: false as const, reason: offer.reason, guidance: offer.guidance }
          : { available: false as const }
      }

      return {
        available: true as const,
        pairingUrl: offer.pairingUrl,
        webClientUrl: offer.webClientUrl,
        endpoint: offer.endpoint,
        deviceId: offer.deviceId,
        expiresAt: offer.offerExpiresAt
      }
    }
  )

  ipc.handle('mobile:listDevices', () => {
    const registry = rpcServer.getDeviceRegistry()
    if (!registry) {
      return { devices: [] }
    }
    const all = registry.listDevices()
    return {
      devices: all
        .filter((d) => isPairedMobileDevice(d) && !isSupersededMobileTokenRow(d, all))
        .map((d) => {
          const keyFingerprint = formatDeviceKeyFingerprint(d.devicePublicKeyB64)
          return {
            deviceId: d.deviceId,
            name: d.name,
            pairedAt: d.pairedAt,
            lastSeenAt: d.lastSeenAt,
            usesLegacyEncryption: usesLegacyE2EE(d),
            ...(d.accountPhone ? { signedIn: true as const } : {}),
            ...(usesOlderPairingMethod(d, all) ? { olderPairingMethod: true as const } : {}),
            ...(keyFingerprint ? { keyFingerprint } : {})
          }
        })
    }
  })

  ipc.handle('mobile:listRuntimeAccessGrants', () => {
    const registry = rpcServer.getDeviceRegistry()
    if (!registry) {
      return { grants: [] }
    }
    // Runtime links are bearer credentials immediately, so unconnected grants must remain revocable.
    const all = registry.listDevices({ fresh: true })
    return {
      grants: all
        // A relayed client's child is its desktop's to manage, and goes with that desktop's grant.
        .filter((d) => d.scope === 'runtime' && d.parentDeviceId === undefined)
        .sort((a, b) => b.pairedAt - a.pairedAt)
        .map((d) => toRuntimeAccessGrant(d, all))
    }
  })

  ipc.handle('mobile:revokeDevice', async (_event, args: { deviceId: string }) => {
    const registry = rpcServer.getDeviceRegistry()
    if (!registry) {
      return { revoked: false }
    }
    const { revoked, ...rest } = await rpcServer.revokeMobileDevice(args.deviceId)
    if (
      !revoked &&
      registry.isReadable() &&
      !registry.listDevices({ fresh: true }).some((device) => device.deviceId === args.deviceId)
    ) {
      return { revoked: false, alreadyRevoked: true }
    }
    return { revoked, ...rest }
  })

  ipc.handle('mobile:revokeRuntimeAccess', (_event, args: { deviceId: string }) => {
    const registry = rpcServer.getDeviceRegistry()
    if (!registry) {
      return { revoked: false }
    }
    const revoked = rpcServer.revokeRuntimeAccess(args.deviceId)
    if (
      !revoked &&
      registry.isReadable() &&
      !registry.listDevices({ fresh: true }).some((device) => device.deviceId === args.deviceId)
    ) {
      return { revoked: false, alreadyRevoked: true }
    }
    return { revoked }
  })

  ipc.handle('mobile:getWindowsFirewallStatus', (_event, args?: { address?: string }) => {
    const port = getWebSocketPort(rpcServer.getWebSocketEndpoint())
    return inspectWindowsMobileFirewall(port, args?.address, firewallEnvironment)
  })

  ipc.handle('mobile:repairWindowsFirewall', (event: IpcMainInvokeEvent) => {
    if (!isWindowRenderer(event)) {
      return { ok: false as const, reason: 'unsupported' as const }
    }
    // Firewall repair derives privileged inputs from runtime state, never renderer payloads.
    const port = getWebSocketPort(rpcServer.getWebSocketEndpoint())
    return repairWindowsMobileFirewall(port, firewallEnvironment)
  })

  ipc.handle('mobile:openWindowsNetworkSettings', async (event: IpcMainInvokeEvent) => {
    if (!isWindowRenderer(event) || firewallEnvironment.platform !== 'win32') {
      return false
    }
    const openSettings =
      dependencies.openWindowsNetworkSettings ??
      (() => shell.openExternal('ms-settings:network-status'))
    await openSettings()
    return true
  })

  ipc.handle(
    'mobile:getRelayStatus',
    (): MobileRelayStatusDetail => dependencies.getRelayStatus?.() ?? { status: 'offline' }
  )

  if (ipc === ipcMain) {
    ipc.handle('mobile:consumePendingUnpairedDeviceAuthFailure', (event) => {
      if (!isWindowRenderer(event)) {
        return false
      }
      return dependencies.consumePendingUnpairedDeviceAuthFailure?.(event.sender.id) ?? false
    })
  }
}

function isWindowRenderer(event: IpcMainInvokeEvent): boolean {
  return !event.sender.isDestroyed() && event.sender.getType() === 'window'
}
