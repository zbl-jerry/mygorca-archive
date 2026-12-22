import { expect, it } from 'vitest'
import { createHookListenerState } from '../../shared/agent-hook-listener/listener-state'
import { normalizeAntigravityEvent } from '../../shared/agent-hook-listener/providers/antigravity/antigravity-events'
import { antigravityQuotaFailure } from '../acp/acp-dialects/antigravity-quota-notice'
import {
  agyQuotaGroup,
  agyQuotaGroupMatchesAutoSwitchStrategy,
  isAgyQuotaTrigger,
  readAgySwitchBackups
} from './agy-quota-group'
import type { StoredAntigravityAccount } from './native-account-store'
import { parseAntigravityNativeCredential } from './native-credential-codec'
import { credential } from './native-account-test-fixtures'

const account = (
  id: string,
  generation: number,
  signedOutAt?: number
): StoredAntigravityAccount => ({
  id,
  email: `${id}@example.invalid`,
  subject: id,
  authMethod: 'consumer',
  createdAt: 1,
  updatedAt: 100,
  credentials: credential(id, generation),
  ...(signedOutAt === undefined ? {} : { signedOutAt })
})

it('skips a saved account usage found signed out until a newer credential is saved', () => {
  const backups = (b: StoredAntigravityAccount) =>
    readAgySwitchBackups(
      { accounts: [account('a', 1), b, account('c', 3)], selectedAccountId: 'a' },
      parseAntigravityNativeCredential,
      new Set(),
      200
    )?.backups.map((entry) => entry.account.id)

  expect(backups(account('b', 2))).toEqual(['b', 'c'])
  expect(backups(account('b', 2, 150))).toEqual(['c'])
  expect(backups({ ...account('b', 2, 150), updatedAt: 160 })).toEqual(['b', 'c'])
})

it('files a real agy 1.5.24 quota Stop under its Gemini model group', () => {
  // Stop shape captured from agy 1.5.24; the error is the quota text agy printed on Dec 9.
  const error =
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 106h34m52s.'
  const row = normalizeAntigravityEvent(createHookListenerState(), 'Stop', '', 'pane', {
    hookEventName: 'Stop',
    terminationReason: 'ERROR',
    error,
    fullyIdle: true,
    modelName: 'gemini-4-neon-medium',
    lastUserInput: 'say hi',
    conversationId: '11111111-1111-4111-8111-111111111111',
    rootConversationId: '11111111-1111-4111-8111-111111111111',
    executionNum: 0,
    continuationActive: false,
    cwd: '',
    workspacePaths: []
  })
  const at = Date.UTC(2026, 11, 9, 12)
  const message = row?.mainAgent?.failure?.message
  expect(message).toBe(error)
  expect(antigravityQuotaFailure(message ?? '', at)).toEqual({
    stopReason: 'rate_limit',
    usageLimit: { resetsAt: at + ((106 * 60 + 34) * 60 + 52) * 1000 }
  })
  expect(agyQuotaGroup(row?.model)).toBe('gemini')
})

it('filters quota groups according to the configured auto-switch strategy', () => {
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('gemini', 'either')).toBe(true)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('3p', 'either')).toBe(true)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('all', 'either')).toBe(true)

  expect(agyQuotaGroupMatchesAutoSwitchStrategy('gemini', 'gemini')).toBe(true)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('3p', 'gemini')).toBe(false)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('all', 'gemini')).toBe(false)

  expect(agyQuotaGroupMatchesAutoSwitchStrategy('gemini', '3p')).toBe(false)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('3p', '3p')).toBe(true)
  expect(agyQuotaGroupMatchesAutoSwitchStrategy('all', '3p')).toBe(false)

  expect(isAgyQuotaTrigger({ cut: {} })).toBe(true)
  expect(isAgyQuotaTrigger({ cut: { switchOnly: true } })).toBe(false)
  expect(isAgyQuotaTrigger({ cut: {}, onward: { cause: 'quota' } })).toBe(true)
  expect(isAgyQuotaTrigger({ cut: {}, onward: { cause: 'prediction-denied' } })).toBe(false)
  expect(isAgyQuotaTrigger({ cut: {}, onward: { cause: 'signed-out' } })).toBe(false)
  expect(isAgyQuotaTrigger({ cut: {}, onward: {} })).toBe(false)
})
