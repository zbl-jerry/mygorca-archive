// The model and options a bot's new conversation starts on.
import type { Bot } from '../../shared/bot-types'
import {
  newChatPermissionMode,
  newChatPermissionModeForSettings,
  type AgentChatPermissionChoice,
  type NewChatPermissionSettings
} from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import { botLaunchSeedOptions } from '../../shared/bots/bot-launch'
import {
  explicitStructuredLaunchSeedOptions,
  STRUCTURED_LAUNCH_SEED_OPTION_IDS
} from '../../shared/native-chat/input/session-options/native-chat-session-option-defaults'
import { unpickedFastModeIsOff } from '../../shared/agent-session/options/model-catalog/agent-model-catalog-ownership'
import { supportedStructuredSeedOptions } from '../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'

/** Chats an `alwaysNew` start opened for a caller that sends next: kept out of empty-chat reuse
 *  while still empty, so a plain New Chat cannot adopt the conversation a caller is about to write
 *  its first message into. In memory only, so a host restart releases the claim. */
const claimedNewChats = new Set<string>()

/** Bounds the claim set on hosts whose callers only ever start `alwaysNew` chats, so the
 *  empty-chat reuse scan cannot be their only cleanup. The oldest claims go first. */
const MAX_CLAIMED_NEW_CHATS = 512

/** Whether a chat is empty right now, by the same fields `botChatRecordEmpty` reads.
 *  Undefined while its record is not there yet, so a start still creating it keeps its claim. */
export function currentBotChatEmpty(chatId: string): boolean | undefined {
  const record = getStructuredAgentSessionHost()?.deps.store.getConversation(chatId)
  if (!record) {
    return undefined
  }
  return (
    !record.lastTurn &&
    record.providerHandleChain.length === 0 &&
    !record.conversationName &&
    !record.forkedFrom
  )
}

export function reserveNewBotChat(
  sessionId: string,
  alwaysNew?: boolean,
  claimedChatEmpty?: (chatId: string) => boolean | undefined
): string {
  // Every start prunes claims whose chats received a turn, so hosts whose callers only ever
  // start `alwaysNew` chats still release them without waiting for a plain start to scan.
  if (claimedChatEmpty) {
    for (const claimedId of claimedNewChats) {
      if (claimedChatEmpty(claimedId) === false) {
        claimedNewChats.delete(claimedId)
      }
    }
  }
  if (alwaysNew === true) {
    claimedNewChats.add(sessionId)
    while (claimedNewChats.size > MAX_CLAIMED_NEW_CHATS) {
      const oldest = claimedNewChats.values().next().value
      if (oldest === undefined) {
        break
      }
      claimedNewChats.delete(oldest)
    }
  }
  return sessionId
}

type LaunchSettings = Parameters<typeof explicitStructuredLaunchSeedOptions>[0]

/**
 * The bot's own launch comes first. A conversation the owner opens keeps the chat defaults otherwise.
 * Background work (Look around, tidy-up, an automation's new conversation) never reads the model
 * remembered from the owner's last chat pick: without the bot's own model it takes the owner's
 * explicit default for the agent (Settings > Agents), else the agent's own default. A launch that
 * sets only options keeps them over that default.
 */
export function botStartOptions(
  settings: () => LaunchSettings,
  bot: Pick<Bot, 'agent' | 'launch'>,
  background: boolean
): Record<string, string> {
  const own = botLaunchSeedOptions(bot.launch)
  if (!background || own?.model) {
    return own ?? {}
  }
  return {
    ...explicitStructuredLaunchSeedOptions(settings(), bot.agent),
    ...own
  }
}

export function botEffectiveLaunchOptions(
  settings: LaunchSettings,
  bot: Pick<Bot, 'agent' | 'launch'>
): Record<string, string> {
  return supportedStructuredSeedOptions(
    bot.agent,
    botStartOptions(() => settings, bot, true)
  )
}

export function botEffectivePermissionMode(
  settings: NewChatPermissionSettings | null,
  bot: Pick<Bot, 'permissionMode'> & { agent: string }
): AgentChatPermissionChoice | undefined {
  return (
    (bot.permissionMode
      ? newChatPermissionMode(bot.agent, bot.permissionMode)
      : newChatPermissionModeForSettings(bot.agent, settings)) ?? undefined
  )
}

/** How a host's new chats start for a bot, its defaults included. */
export type BotNewChatOptions = {
  launchOptions: (bot: Pick<Bot, 'agent' | 'launch'>) => Readonly<Record<string, string>>
  permissionMode: (bot: Pick<Bot, 'agent' | 'permissionMode'>) => string | undefined
}

export function botNewChatOptions(
  settings: () => LaunchSettings & NewChatPermissionSettings
): BotNewChatOptions {
  return {
    launchOptions: (bot) => botEffectiveLaunchOptions(settings(), bot),
    permissionMode: (bot) => botEffectivePermissionMode(settings(), bot)
  }
}

export function botLaunchOptionsMatch(
  agent: string,
  recordOptions: Readonly<Record<string, string>> | undefined,
  expectedOptions: Readonly<Record<string, string>>
): boolean {
  const saved = supportedStructuredSeedOptions(agent, recordOptions)
  const expected = supportedStructuredSeedOptions(agent, expectedOptions)
  const fastOff = unpickedFastModeIsOff(agent)
  const norm = (opts: Record<string, string>, k: string) =>
    k === 'fastMode' && opts[k] === 'false' && fastOff ? undefined : opts[k]
  return STRUCTURED_LAUNCH_SEED_OPTION_IDS.every((key) => norm(saved, key) === norm(expected, key))
}

type ReusableChatStore = {
  isSessionInBackground?: (sessionId: string) => boolean
  getRecord: (id: string) => {
    provider: string
    permissionMode?: string
    options?: Readonly<Record<string, string>>
  } | null
} | null

/** A chat started in Auto runs in Ask once its agent or account turns Auto down, as a new one would. */
function reusablePermissionMode(expected: string | undefined, actual: string | undefined): boolean {
  return expected === undefined || actual === expected || (expected === 'auto' && actual === 'ask')
}

export function findReusableEmptyBotChat(
  chats: readonly { chatId: string; empty: boolean }[],
  tabbed: ReadonlySet<string>,
  store: ReusableChatStore,
  bot: Pick<Bot, 'agent' | 'launch' | 'permissionMode'>,
  reusable: (chatId: string) => boolean,
  { launchOptions, permissionMode }: BotNewChatOptions
): string | null {
  for (const chat of chats) {
    if (!chat.empty) {
      claimedNewChats.delete(chat.chatId)
    }
  }
  const expected = launchOptions(bot)
  const expectedPermissionMode = permissionMode(bot)
  return (
    chats.find((c) => {
      const open = tabbed.has(c.chatId) || store?.isSessionInBackground?.(c.chatId) === true
      const record = c.empty && open ? store?.getRecord(c.chatId) : null
      return (
        record?.provider === bot.agent &&
        reusablePermissionMode(expectedPermissionMode, record.permissionMode) &&
        botLaunchOptionsMatch(bot.agent, record.options, expected) &&
        !claimedNewChats.has(c.chatId) &&
        // The chat list was read before the tab lookup awaited, so a first turn may have landed since.
        currentBotChatEmpty(c.chatId) !== false &&
        reusable(c.chatId)
      )
    })?.chatId ?? null
  )
}
