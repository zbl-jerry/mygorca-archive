import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ComputerBatchApprovedApp } from '../../../shared/computer/computer-batch-types'
import type { SecretStore } from '../../../shared/secure-storage/secret-store'

const ENVELOPE_PREFIX = 'orca-computer-batch-approvals:v1:'

/** Apps the user allowed step batches to control. Kept out of settings so no settings writer can add one. */
export type ComputerBatchApprovals = {
  list(): Promise<ComputerBatchApprovedApp[]>
  /** Call only for an app the user just allowed in Orca's own prompt. */
  grant(app: ComputerBatchApprovedApp): Promise<void>
  revoke(bundleId: string): Promise<void>
}

function isApprovedApp(value: unknown): value is ComputerBatchApprovedApp {
  return (
    typeof value === 'object' &&
    value !== null &&
    'bundleId' in value &&
    typeof value.bundleId === 'string' &&
    value.bundleId.length > 0 &&
    'name' in value &&
    typeof value.name === 'string'
  )
}

export function createComputerBatchApprovals(options: {
  filePath: string
  secrets: SecretStore
}): ComputerBatchApprovals {
  const { filePath, secrets } = options
  let apps: Promise<ComputerBatchApprovedApp[]> | null = null
  let lastWrite: Promise<void> = Promise.resolve()

  // Why: a list sealed with anything weaker than the OS keychain could be written by an agent, so it is not kept on disk.
  const canSeal = (): boolean =>
    secrets.isEncryptionAvailable() &&
    secrets.describeSealing?.().kind === 'os-keychain' &&
    secrets.mockKeychain?.() !== true

  const load = async (): Promise<ComputerBatchApprovedApp[]> => {
    if (!canSeal()) {
      return []
    }
    try {
      const raw = await readFile(filePath, 'utf8')
      if (!raw.startsWith(ENVELOPE_PREFIX)) {
        return []
      }
      const sealed = Buffer.from(raw.slice(ENVELOPE_PREFIX.length), 'base64')
      const stored: unknown = JSON.parse(secrets.decryptString(sealed))
      return Array.isArray(stored) ? stored.filter(isApprovedApp) : []
    } catch {
      // Missing, edited or sealed by another key: the user is asked again.
      return []
    }
  }

  const persist = async (next: ComputerBatchApprovedApp[]): Promise<void> => {
    if (!canSeal()) {
      return
    }
    const sealed = secrets.encryptString(JSON.stringify(next)).toString('base64')
    await mkdir(dirname(filePath), { recursive: true })
    const staged = `${filePath}.${process.pid}.tmp`
    await writeFile(staged, `${ENVELOPE_PREFIX}${sealed}`, { mode: 0o600 })
    await rename(staged, filePath)
  }

  const current = (): Promise<ComputerBatchApprovedApp[]> => (apps ??= load())

  const change = async (
    edit: (known: ComputerBatchApprovedApp[]) => ComputerBatchApprovedApp[]
  ): Promise<void> => {
    const known = await current()
    const next = Promise.resolve(edit(known))
    apps = next
    // One write at a time, in the order the changes were made.
    const write = lastWrite.then(async () => persist(await next))
    lastWrite = write.catch(() => {})
    try {
      await write
    } catch (error) {
      // The list must keep saying what the file on disk will say after a restart.
      if (apps === next) {
        apps = Promise.resolve(known)
      }
      throw error
    }
  }

  return {
    list: async () => [...(await current())],
    grant: async (app) => {
      const allowed = { bundleId: app.bundleId, name: app.name }
      const add = (known: ComputerBatchApprovedApp[]): ComputerBatchApprovedApp[] => [
        ...known.filter((other) => other.bundleId !== app.bundleId),
        allowed
      ]
      try {
        await change(add)
      } catch {
        // Not saved: the user's Allow still holds until Orca quits.
        apps = Promise.resolve(add(await current()))
      }
    },
    revoke: (bundleId) => change((known) => known.filter((other) => other.bundleId !== bundleId))
  }
}
