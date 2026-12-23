import { describe, expect, it } from 'vitest'
import { selectBareRecipientOwner } from './recipient-owner-selection'

const CHAT = 'orca_session_id:chat-a'

const select = (
  senderCoordinates: boolean,
  options?: {
    directRecipient?: boolean
    fallback?: () => ReturnType<typeof selectBareRecipientOwner>
  }
) =>
  selectBareRecipientOwner({
    handle: CHAT,
    senderRunId: 'run-r',
    boundRuns: () => [],
    dispatches: () => [],
    ownerRunIds: () => ['run-r'],
    directRecipient: options?.directRecipient ?? true,
    senderCoordinates: () => senderCoordinates,
    fallback: options?.fallback ?? (() => ({ ok: true, to: CHAT, runId: 'run-r' }))
  })

describe('mail to a live chat or plain terminal from a Run it once coordinated', () => {
  it('follows the Run when a worker there sends it', () => {
    expect(select(false)).toEqual({ ok: true, to: 'run:run-r', runId: 'run-r' })
  })

  it("leaves the Run to reach the recipient when that Run's coordinator sends it", () => {
    expect(select(true)).toEqual({ ok: true, to: CHAT, runId: undefined })
  })

  it('keeps following the Run for non-direct recipients even when the coordinator sends it', () => {
    expect(select(true, { directRecipient: false })).toEqual({
      ok: true,
      to: 'run:run-r',
      runId: 'run-r'
    })
  })

  it('keeps following the Run once the direct recipient is closed', () => {
    const unreachable = {
      ok: false as const,
      code: 'terminal_not_found' as const,
      message: 'gone',
      warning: { code: 'recipient_unreachable' as const, recipient: CHAT, message: 'gone' }
    }
    expect(select(true, { fallback: () => unreachable })).toEqual({
      ok: true,
      to: 'run:run-r',
      runId: 'run-r'
    })
  })
})
