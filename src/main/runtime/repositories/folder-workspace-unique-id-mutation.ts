import type { RuntimeStore } from '../construction/runtime-store-contract'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { isHiddenOrcadFolderWorkspace } from '../workspaces/catalog/runtime-visible-catalog'
import {
  assertUniqueFolderWorkspaceId,
  folderCatalogOf
} from '../workspaces/catalog/workspace-selector-candidates'

/** `requireUniqueId` refuses a folder id that several folder workspaces share, before any side effect. */
export type FolderWorkspaceMutationOptions = {
  requireUniqueId?: boolean
  excludeHiddenOrcadSources?: boolean
}

export function assertUniqueIdWhenRequired(
  store: RuntimeStore,
  folderWorkspaceId: string,
  options: FolderWorkspaceMutationOptions,
  outcome?: string
): void {
  if (options.requireUniqueId) {
    assertUniqueFolderWorkspaceId(
      folderCatalogOf(store),
      folderWorkspaceId,
      folderWorkspaceKey(folderWorkspaceId),
      outcome
    )
  }
}

export function assertUniqueIdAndVisibleFolder(
  store: RuntimeStore,
  folderWorkspaceId: string,
  options: FolderWorkspaceMutationOptions,
  outcome?: string
): boolean {
  assertUniqueIdWhenRequired(store, folderWorkspaceId, options, outcome)
  return !(
    options.excludeHiddenOrcadSources && isHiddenOrcadFolderWorkspace(store, folderWorkspaceId)
  )
}
