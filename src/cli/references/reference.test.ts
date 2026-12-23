import { describe, expect, it, vi } from 'vitest'
import { WORKTREE_LINKED_ITEMS_DELTA_RUNTIME_CAPABILITY } from '../../shared/workspace-attachments/workspace-attachment-capabilities'
import { REFERENCE_HANDLERS } from './reference'
import type { HandlerContext } from '../dispatch/dispatch'

describe('reference CLI folder update refusal', () => {
  it('throws selector_not_found and does not reread references when folderWorkspace.update returns null', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'status.get') {
        return {
          ok: true,
          result: { capabilities: [WORKTREE_LINKED_ITEMS_DELTA_RUNTIME_CAPABILITY] }
        }
      }
      if (method === 'reference.list') {
        return {
          ok: true,
          result: {
            worktree: {
              id: 'folder:folder-hidden',
              kind: 'folder',
              name: 'Hidden'
            },
            references: []
          }
        }
      }
      if (method === 'folderWorkspace.update') {
        return { ok: true, result: { folderWorkspace: null } }
      }
      throw new Error(`unexpected method: ${method}`)
    })
    const rawCtx = {
      flags: new Map<string, string | boolean>([
        ['worktree', 'name:hidden'],
        ['url', 'https://github.com/stablyai/orca/pull/1']
      ]),
      client: { call, isRemote: false },
      cwd: '/tmp',
      json: true,
      rawArgs: []
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: mutateReferences reads only client.call and client.isRemote from the context.
    const ctx = rawCtx as unknown as HandlerContext

    await expect(REFERENCE_HANDLERS['reference add'](ctx)).rejects.toMatchObject({
      code: 'selector_not_found'
    })
    const listCalls = call.mock.calls.filter(([method]) => method === 'reference.list')
    expect(listCalls).toHaveLength(1)
  })
})
