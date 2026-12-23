import type { RuntimeSyncWindowGraph } from '../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { DesktopSessionFocus } from './desktop-session-focus'
import { OrcaRuntimeWithAttachWindow } from './session-graph-promotion'

export abstract class OrcaRuntimeWithDesktopSessionFocus extends OrcaRuntimeWithAttachWindow {
  protected readonly desktopSessionFocus = new DesktopSessionFocus()

  readActiveSessionId(
    worktreeId: string,
    workspaceHost?: ExecutionHostId
  ): string | null | undefined {
    return this.desktopSessionFocus.read(worktreeId, this.isReadyFocusPublisher, workspaceHost)
  }

  readActiveSessionFolder(worktreeId: string, workspaceHost?: ExecutionHostId): string | undefined {
    return this.desktopSessionFocus.readFolder(
      worktreeId,
      this.isReadyFocusPublisher,
      workspaceHost
    )
  }

  /** The publishing window itself, not the authoritative one: authority can move to a pop-out. */
  private readonly isReadyFocusPublisher = (windowId: number, generation: string): boolean =>
    this.graphStatus === 'ready' && this.windowPublishers.isCurrentPublisher(windowId, generation)

  onActiveSessionChanged(listener: () => void): () => void {
    return this.desktopSessionFocus.subscribe(listener)
  }

  /** Notifies once the step that produced `result` changed which window is ready. */
  protected afterFocusChange<T>(result: T): T {
    this.desktopSessionFocus.notify()
    return result
  }

  protected isFocusReadable(): boolean {
    return this.desktopSessionFocus.isReadable(this.isReadyFocusPublisher)
  }

  protected commitRendererFocus(
    windowId: number,
    generation: string | null | undefined,
    graph: RuntimeSyncWindowGraph,
    wasReadable: boolean
  ): void {
    const notified = this.desktopSessionFocus.publish(
      windowId,
      generation,
      graph.activeSessionIdsByWorkspace,
      graph.activeSessionFoldersByWorkspace,
      graph.activeSessionHostsByWorkspace
    )
    // A generation-less reinstall by main can make the kept selection readable again without publishing.
    if (!notified && !wasReadable && this.isFocusReadable()) {
      this.desktopSessionFocus.notify()
    }
  }
}
