import React from 'react'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/class-names'
import { RepoIconGlyph } from '@/components/repo/repo-icon'
import { RepoForkIndicator } from '@/components/repo/repo-fork-indicator'
import { RepoMark } from '@/components/repo/RepoMark'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { FolderWorkspacePathStatus } from '../../../../../../shared/folder-workspaces/folder-workspace-path-status'
import type { ProjectGroup } from '../../../../../../shared/project/groups/project-group-types'
import type { GroupHeaderRow } from '../../../../../../shared/sidebar-list/row-types'
import { FolderPathStatusIndicator } from './FolderPathStatusIndicator'
import { FolderGroupWslBridgeOfflineIndicator } from './FolderGroupWslBridgeOfflineIndicator'
import type { getSidebarHeaderVisual } from './header-visuals'
import type { ProjectHeaderHostContext } from './project-header-host-context'
import { ProjectHeaderHostLabel } from './ProjectHeaderHostLabel'
import { RepoScanUnavailableIndicator } from './RepoScanUnavailableIndicator'

export function SectionHeaderGlyph({
  row,
  repoHeaderColor,
  headerVisual
}: {
  row: GroupHeaderRow
  repoHeaderColor: string | undefined
  headerVisual: ReturnType<typeof getSidebarHeaderVisual>
}): React.JSX.Element {
  return (
    <div
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[4px]',
        repoHeaderColor ? 'text-muted-foreground' : headerVisual.tone
      )}
    >
      {row.repo && repoHeaderColor ? (
        // Same resolved mark as the workspace cards, so auto colors and clash boxes match.
        <RepoMark repo={row.repo} size="md" />
      ) : row.repo ? (
        <RepoIconGlyph repoIcon={row.repo.repoIcon} className="size-4" iconClassName="size-3.5" />
      ) : (
        <headerVisual.icon className="size-3" />
      )}
    </div>
  )
}

export function SectionHeaderTitle({
  isPinnedHeader,
  headerTitleTone,
  label,
  row,
  hostContext,
  projectGroupPathStatus,
  folderBackedProjectGroup,
  projectGroupHostIdForHeader,
  isRepoHeader,
  onDeleteProjectGroup
}: {
  isPinnedHeader: boolean
  headerTitleTone: string
  label: string
  row: GroupHeaderRow
  hostContext: ProjectHeaderHostContext | undefined
  projectGroupPathStatus: FolderWorkspacePathStatus | null
  folderBackedProjectGroup: ProjectGroup | null
  projectGroupHostIdForHeader: ExecutionHostId | undefined
  isRepoHeader: boolean
  onDeleteProjectGroup: ComponentProps<typeof FolderGroupWslBridgeOfflineIndicator>['onDelete']
}): React.JSX.Element {
  return (
    <div className={cn('min-w-0', isPinnedHeader ? undefined : 'flex-1')}>
      <div className="flex min-w-0 items-center gap-1.5">
        <div className={cn('min-w-0 truncate text-[13px] leading-4', headerTitleTone)}>{label}</div>
        {hostContext ? <ProjectHeaderHostLabel context={hostContext} /> : null}
        <RepoForkIndicator upstream={row.repo?.upstream} />
        <FolderPathStatusIndicator status={projectGroupPathStatus} />
        <FolderGroupWslBridgeOfflineIndicator
          group={folderBackedProjectGroup}
          label={label}
          hostId={projectGroupHostIdForHeader}
          onDelete={onDeleteProjectGroup}
        />
        {isRepoHeader ? (
          <RepoScanUnavailableIndicator repo={row.repo!} headerHostId={row.hostId} />
        ) : null}
      </div>
    </div>
  )
}
