// Track Freehand config paths Orca has installed hooks into so profile switches never orphan them.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { recoverHeldHooksJsonSync } from '../agent-hooks/installation/configuration/hooks-json-hold-publish-async'
import { getFreehandTargetConfigPaths, type FreehandHookTargetOptions } from './hook-settings'

function getManagedHomesRegistryPath(): string {
  return join(homedir(), '.orca', 'agent-hooks', 'freehand-managed-configs.json')
}

export function readManagedFreehandConfigPaths(): string[] {
  const registryPath = getManagedHomesRegistryPath()
  try {
    const parsed: unknown = JSON.parse(readFileSync(registryPath, 'utf8'))
    if (!Array.isArray(parsed)) {
      return []
    }
    return [
      ...new Set(
        parsed
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          .map((entry) => resolve(entry))
      )
    ]
  } catch {
    return []
  }
}

function writeManagedFreehandConfigPaths(paths: readonly string[]): void {
  const registryPath = getManagedHomesRegistryPath()
  try {
    if (paths.length === 0) {
      if (existsSync(registryPath)) {
        rmSync(registryPath, { force: true })
      }
      return
    }
    mkdirSync(dirname(registryPath), { recursive: true })
    writeFileSync(registryPath, `${JSON.stringify(paths, null, 2)}\n`, 'utf8')
  } catch {
    // Best-effort tracking: registry I/O errors must never fail hook installation or removal.
  }
}

export function recordManagedFreehandConfigPath(configPath: string): void {
  const normalized = resolve(configPath)
  const existing = readManagedFreehandConfigPaths()
  if (existing.includes(normalized)) {
    return
  }
  writeManagedFreehandConfigPaths([...existing, normalized])
}

export function forgetManagedFreehandConfigPath(configPath: string): void {
  const normalized = resolve(configPath)
  const existing = readManagedFreehandConfigPaths()
  const next = existing.filter((entry) => entry !== normalized)
  if (next.length !== existing.length) {
    writeManagedFreehandConfigPaths(next)
  }
}

export function collectFreehandRemovalTargets(options?: FreehandHookTargetOptions): {
  primary: string
  all: string[]
} {
  const { primary, all } = getFreehandTargetConfigPaths(options)
  if (options?.freehandHome?.trim()) {
    return { primary, all }
  }
  const seen = new Set(all.map((configPath) => resolve(configPath)))
  const targets = [...all]
  for (const recorded of readManagedFreehandConfigPaths()) {
    if (seen.has(recorded)) {
      continue
    }
    if (!existsSync(recorded) && recoverHeldHooksJsonSync(recorded) === 'none') {
      forgetManagedFreehandConfigPath(recorded)
      continue
    }
    seen.add(recorded)
    targets.push(recorded)
  }
  return { primary, all: targets }
}
