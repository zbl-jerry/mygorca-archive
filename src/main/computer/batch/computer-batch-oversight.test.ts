import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ComputerBatchResult,
  ComputerBatchRun
} from '../../../shared/computer/computer-batch-types'
import type { SecretStore } from '../../../shared/secure-storage/secret-store'
import {
  createComputerBatchApprovalPrompt,
  type ComputerBatchApprovalPrompt
} from './computer-batch-approval-prompt'
import { createComputerBatchApprovals } from './computer-batch-approvals'
import {
  runOverseenComputerBatch,
  setComputerBatchOversight,
  stopComputerBatchRun,
  type ComputerBatchOversight
} from './computer-batch-oversight'

const timings = {
  stepMs: [],
  settleMs: 0,
  observeMs: 0,
  settled: true,
  helperMs: 0,
  transportMs: 0
}
const notes = { bundleId: 'com.apple.Notes', name: 'Notes' }
const request = { app: 'Notes', steps: [{ do: 'type' as const, text: 'x' }] }
const TIMEOUT_MS = 60_000
const MIN_ANSWER_MS = 500

// Stands in for the OS keychain: only this object can seal or unseal.
function keychain(kind: 'os-keychain' | 'none' = 'os-keychain'): SecretStore {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`sealed:${text}`),
    decryptString: (cipher) => {
      const text = cipher.toString()
      if (!text.startsWith('sealed:')) {
        throw new Error('not sealed by this keychain')
      }
      return text.slice('sealed:'.length)
    },
    describeProtectionGap: () => null,
    describeSealing: () => (kind === 'none' ? { kind, reason: 'test' } : { kind })
  }
}

// Stands in for the helper: it runs a batch only when the app is in the list it was given.
function helper(runs: ComputerBatchRun[]) {
  return async (batch: ComputerBatchRun): Promise<ComputerBatchResult> => {
    runs.push(batch)
    return batch.approvedApps?.includes(notes.bundleId)
      ? { runId: batch.runId ?? '', results: [{ ok: true }], timings }
      : {
          runId: batch.runId ?? '',
          results: [],
          stoppedAt: 0,
          interrupted: 'needs_approval',
          approval: notes,
          timings
        }
  }
}

describe('step batch approval', () => {
  let dir = ''
  let filePath = ''

  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'orca-batch-approvals-'))
    filePath = join(dir, 'computer-batch-approvals')
  })

  afterEach(() => {
    setComputerBatchOversight(null)
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  type Question = { id: number; answer(allow: boolean): boolean; cancel(): boolean }

  // The desktop's oversight without its window: the same store and prompt, answered by `user`.
  function desk(user: (question: Question, prompt: ComputerBatchApprovalPrompt) => void) {
    const approvals = createComputerBatchApprovals({ filePath, secrets: keychain() })
    const prompt = createComputerBatchApprovalPrompt({
      approvals,
      timeoutMs: TIMEOUT_MS,
      minAnswerMs: MIN_ANSWER_MS,
      onChange: (pending) =>
        pending &&
        user(
          {
            id: pending.id,
            answer: (allow) => prompt.answer(pending.id, allow),
            cancel: () => prompt.cancel()
          },
          prompt
        )
    })
    const oversight: ComputerBatchOversight = {
      begin: () => {},
      step: () => {},
      end: () => {},
      approvedApps: async () => (await approvals.list()).map((app) => app.bundleId),
      askApproval: (_runId, app) => prompt.ask(app),
      cancelApproval: () => prompt.cancel(),
      approvalPending: () => prompt.pending() !== null,
      pointerLeadMs: () => 0
    }
    setComputerBatchOversight(oversight)
    return approvals
  }

  it.each([
    ['the user answers "Don\'t allow"', (question) => question.answer(false)],
    ['the user does not answer', () => void vi.advanceTimersByTimeAsync(TIMEOUT_MS)],
    ['the batch is stopped while asking', (question) => question.cancel()],
    // An Allow that arrives before a person could have read the question.
    [
      'Allow arrives at once and nothing follows',
      (question) => {
        question.answer(true)
        void vi.advanceTimersByTimeAsync(TIMEOUT_MS)
      }
    ],
    // The click was meant for the question before this one.
    [
      'Allow is for an earlier question',
      (question, prompt) => {
        void vi.advanceTimersByTimeAsync(MIN_ANSWER_MS).then(() => {
          prompt.answer(question.id - 1, true)
          void vi.advanceTimersByTimeAsync(TIMEOUT_MS)
        })
      }
    ]
  ] as const)('runs nothing and stores nothing when %s', async (_case, user) => {
    const approvals = desk(user)
    const runs: ComputerBatchRun[] = []

    const result = await runOverseenComputerBatch(request, helper(runs))

    expect(result.results).toEqual([])
    expect(result.interrupted).toBe('needs_approval')
    expect(runs.map((run) => run.approvedApps)).toEqual([[]])
    expect(await approvals.list()).toEqual([])
    expect(existsSync(filePath)).toBe(false)
  })

  it('runs and stores the app only after the user allows it, and asks again once it is removed', async () => {
    const approvals = desk((question) => {
      void vi.advanceTimersByTimeAsync(MIN_ANSWER_MS).then(() => question.answer(true))
    })
    const runs: ComputerBatchRun[] = []

    const result = await runOverseenComputerBatch(request, helper(runs))

    expect(result.results).toEqual([{ ok: true }])
    expect(runs.map((run) => run.approvedApps)).toEqual([[], [notes.bundleId]])
    expect(await approvals.list()).toEqual([notes])
    // A later launch reads the same list back from disk.
    expect(await createComputerBatchApprovals({ filePath, secrets: keychain() }).list()).toEqual([
      notes
    ])
    expect(readFileSync(filePath, 'utf8')).not.toContain(notes.bundleId)

    await approvals.revoke(notes.bundleId)
    expect(await createComputerBatchApprovals({ filePath, secrets: keychain() }).list()).toEqual([])
  })

  it('runs nothing when the batch is stopped before the helper has it', async () => {
    const approvals = desk(() => {})
    await approvals.grant(notes)
    const runs: ComputerBatchRun[] = []

    const running = runOverseenComputerBatch({ ...request, runId: 'run-1' }, helper(runs))
    // The helper has nothing to stop yet; the stop must still hold.
    expect(await stopComputerBatchRun('another-run', async () => false)).toBe(false)
    expect(await stopComputerBatchRun('run-1', async () => false)).toBe(true)
    const result = await running

    expect(runs).toEqual([])
    expect(result.results).toEqual([])
    expect(result.interrupted).toBe('user_stop')
  })

  it('refuses every batch on a host with nobody to ask', async () => {
    const runs: ComputerBatchRun[] = []

    const result = await runOverseenComputerBatch(request, helper(runs))

    expect(result.results).toEqual([])
    expect(runs.map((run) => run.approvedApps)).toEqual([[]])
  })

  it('ignores an approvals file that the keychain did not seal', async () => {
    for (const forged of [
      JSON.stringify([notes]),
      `orca-computer-batch-approvals:v1:${Buffer.from(JSON.stringify([notes])).toString('base64')}`
    ]) {
      writeFileSync(filePath, forged)
      expect(await createComputerBatchApprovals({ filePath, secrets: keychain() }).list()).toEqual(
        []
      )
    }
  })

  it('keeps approvals off disk when the keychain cannot seal them', async () => {
    const approvals = createComputerBatchApprovals({ filePath, secrets: keychain('none') })
    await approvals.grant(notes)

    expect(await approvals.list()).toEqual([notes])
    expect(existsSync(filePath)).toBe(false)
  })
})
