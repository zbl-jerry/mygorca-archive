import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import {
  readAutomaticAccountSwitchHandledCuts,
  readHandledSwitchRoot
} from '../../../shared/settings/host-owned-settings'
import { agyCooldownKey } from '../../antigravity/agy-quota-group'
import { HOST_TEST_NOW as NOW } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { agyCutId } from './automatic-antigravity-quota-cuts'
import { isSignedOutContinueBlockedOnHost } from './automatic-switch-onward'
import { createAgyHarness, RESET } from './automatic-antigravity-account-switch.test-fixture'

vi.mock('../../antigravity/agy-login-change-watch', async (orig) => ({
  ...(await orig()),
  followAgyLoginChanges: () => ({ ready: Promise.resolve(), release: () => {} })
}))

let root: string

beforeEach(async () => {
  // Match the fixture's file-backed login on hosts with a keyring.
  vi.stubEnv('SSH_CONNECTION', '192.0.2.10 54000 192.0.2.20 22')
  root = await mkdtemp(join(tmpdir(), 'orca-agy-strategy-'))
  setAppEnvironment({
    getPath: () => root,
    getAppPath: () => root,
    getVersion: () => '0.0.0',
    isPackaged: () => false,
    onWillQuit: () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('records verified source cooldowns for excluded-pool quota cuts without switching', async () => {
  const h = await createAgyHarness(root)
  const opusCut = await h.makeCut('chat-opus-cooldown', 'a', 'claude-opus-5-5', RESET)
  h.setStrategy('gemini')

  expect(await h.runSwitch([opusCut])).toBeUndefined()
  expect(h.vault().selectedAccountId).toBe('a')
  expect(h.settings().accountCooldowns?.antigravity?.[agyCooldownKey('a', '3p')]).toBe(RESET)
})

it('still rotates root prediction-denied switch-only cuts in an excluded quota pool', async () => {
  const h = await createAgyHarness(root)
  const base = await h.makeCut('chat-opus-pred', 'a', 'claude-opus-5-5', null)
  const predictionDenied = { ...base, cut: { ...base.cut, switchOnly: true as const } }
  h.setStrategy('gemini')

  const outcome = await h.runSwitch([predictionDenied])
  expect(outcome && !('reasons' in outcome)).toBe(true)
  expect(h.vault().selectedAccountId).toBe('b')
  expect(h.settings().accountCooldowns?.antigravity?.[agyCooldownKey('a', '3p')]).toBeUndefined()
})

it('stops an open onward walk when an excluded-pool quota cut skips rotation', async () => {
  const h = await createAgyHarness(root)
  const cut = await h.makeCut('chat-opus-onward-stop', 'a', 'claude-opus-5-5', RESET)
  h.setStrategy('either')
  expect((await h.runSwitch([cut])) && h.vault().selectedAccountId).toBe('b')

  h.setStrategy('gemini')
  const onwardAt = NOW + 1_000
  const onwardResetsAt = onwardAt + 60_000
  const onwardCut = {
    ...cut,
    launchedAccountId: 'b',
    onward: {
      accountId: 'b',
      signedOutAt: onwardAt,
      cause: 'quota' as const,
      resetsAt: onwardResetsAt
    }
  }
  expect(await h.runSwitch([onwardCut], onwardAt)).toBeUndefined()
  expect(h.vault().selectedAccountId).toBe('b')

  const cutId = agyCutId(onwardCut)
  const handled = readAutomaticAccountSwitchHandledCuts(h.settings(), 'antigravity')
  expect(readHandledSwitchRoot(handled, cutId)).toMatchObject({ present: true, stopped: true })
  expect(
    isSignedOutContinueBlockedOnHost(
      h.settings(),
      'antigravity',
      'b',
      0,
      onwardAt,
      'a',
      cutId,
      'quota'
    )
  ).toBe(true)
})
