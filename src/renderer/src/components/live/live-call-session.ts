import { useAppStore } from '@/store'
import {
  LiveAgentOnlyLane,
  type LiveLaneNotice
} from '../../../../shared/live/live-agent-only-lane'
import type { LiveClock, LiveTurn } from '../../../../shared/live/live-session-protocol'
import { LiveTurnTaking } from '../../../../shared/live/live-turn-taking'
import type { VoiceSettings } from '../../../../shared/speech/speech-types'
import { captureDictationContext } from '../dictation/dictation-context'
import { dispatchDictationControl } from '../dictation/dictation-control-events'
import {
  showDictationDisabledToast,
  showDictationNoModelToast,
  showDictationStartErrorToast,
  showMicrophoneDisconnectedToast
} from '../dictation/dictation-toasts'
import { keepLiveCallText, liveCallBridge } from './live-call-bridges'
import { delay, dictationIdle } from './live-call-handover'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { IDLE_LIVE_CALL, liveCallStore, type LiveCallControls } from './live-call-store'

// How long a closed mic's last words may take to come back as text.
const LAST_WORDS_TIMEOUT_MS = 2500
const NOTICE_MS = 2500

export type LiveCallCapture = {
  start(options: {
    bufferAudio: boolean
    sessionId: string
    microphoneDeviceId: string | null
    microphoneDeviceLabel: string | null
    onCaptureLost: () => void
  }): Promise<void>
  stop(): void
  flushBufferedAudio(): Promise<void>
}

type ActiveCall = {
  scopeKey: string
  turn: LiveTurnTaking
  lane: LiveAgentOnlyLane
  /** The speech session the open mic feeds; null while muted. */
  micSession: string | null
  waiting: readonly LiveTurn[]
  /** Set once the call ends: what is still heard goes to the message box, not to the agent. */
  kept: string[] | null
  heardAnything: boolean
}

/** One open-mic conversation at a time: the mic, its speech sessions, and the turns they become. */
export class LiveCallSession implements LiveCallControls {
  private call: ActiveCall | null = null
  // A closed mic's session keeps its call until its last words are in.
  private readonly owners = new Map<string, ActiveCall>()
  private readonly stopped = new Map<string, () => void>()
  private micRun = 0
  private noticeTimer: ReturnType<typeof setTimeout> | null = null

  private readonly clock: LiveClock = {
    now: () => performance.now(),
    setTimer: (run, ms) => {
      const timer = setTimeout(() => {
        run()
        this.sync()
      }, ms)
      return () => clearTimeout(timer)
    }
  }

  private closing: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly capture: LiveCallCapture,
    private readonly voice: () => VoiceSettings | undefined
  ) {}

  start = (scopeKey: string): void => {
    void this.begin(scopeKey)
  }

  /** Resolves once the call's last words have arrived. */
  end = (): Promise<void> => this.finish()

  setMuted = (muted: boolean): void => {
    const call = this.call
    const { phase } = liveCallStore.getState()
    if (!call || phase === 'idle') {
      return
    }
    if (!muted) {
      if (phase === 'muted') {
        void this.openMic(call)
      }
      return
    }
    if (phase !== 'muted') {
      const startedAt = performance.now()
      this.closeMic(call)
      performance.measure('live-call-mute', { start: startedAt, end: performance.now() })
      liveCallStore.setState({ phase: 'muted' })
      this.sync()
    }
  }

  sendNow = (): void => {
    this.call?.turn.endTurn('explicit')
    this.sync()
  }

  /** The selected speech model changed: the next words go to the new one, the heard ones stay. */
  modelChanged(modelId: string | undefined): void {
    const call = this.call
    const state = liveCallStore.getState()
    if (!call || !modelId || state.modelId === modelId) {
      return
    }
    if (state.phase === 'muted') {
      liveCallStore.setState({ modelId })
      return
    }
    this.closeMic(call)
    void this.openMic(call)
  }

  partial(sessionId: string, text: string): void {
    this.owners.get(sessionId)?.turn.partial(text)
    this.sync()
  }

  final(sessionId: string, text: string): void {
    const call = this.owners.get(sessionId)
    if (!call) {
      return
    }
    call.heardAnything = true
    call.turn.final(text)
    this.sync()
  }

  pending(sessionId: string, pending: boolean): void {
    const call = this.owners.get(sessionId)
    if (!call) {
      return
    }
    call.turn.speech(pending)
    // Nothing is pending and no final came: the phrase held no words after all.
    if (!pending && call.turn.segments.some((segment) => !segment.final)) {
      call.turn.final('')
    }
    this.sync()
  }

  sessionStopped(sessionId: string): void {
    this.stopped.get(sessionId)?.()
  }

  sessionFailed(sessionId: string, error: string): void {
    const call = this.owners.get(sessionId)
    if (!call || call.micSession !== sessionId || call !== this.call) {
      return
    }
    showDictationStartErrorToast(error)
    this.setMuted(true)
  }

  private async begin(scopeKey: string): Promise<void> {
    if (this.call) {
      return
    }
    const voice = this.voice()
    if (!voice?.sttModel) {
      showDictationNoModelToast()
      return
    }
    if (!voice.enabled) {
      showDictationDisabledToast()
      return
    }
    const lane = new LiveAgentOnlyLane(() => liveCallBridge(scopeKey), this.clock, {
      onOutbox: (turns) => {
        call.waiting = turns
        this.sync()
      },
      onNotice: (notice) => this.notice(notice)
    })
    const turn = new LiveTurnTaking(this.clock, (input) => {
      if (!call.kept) {
        lane.accept(input)
      } else if (input.type === 'turn_end') {
        call.kept.push(input.turn.text)
      }
    })
    const call: ActiveCall = {
      scopeKey,
      turn,
      lane,
      micSession: null,
      waiting: [],
      kept: null,
      heardAnything: false
    }
    this.call = call
    liveCallStore.setState({
      ...IDLE_LIVE_CALL,
      phase: 'starting',
      scopeKey,
      modelId: voice.sttModel
    })
    // Dictation lands its words before the call takes the microphone.
    if (useAppStore.getState().dictationState !== 'idle') {
      dispatchDictationControl('stop')
      await dictationIdle()
    }
    // A Mute pressed during that wait stays: the microphone opens on Unmute.
    if (this.call === call && liveCallStore.getState().phase !== 'muted') {
      await this.openMic(call)
    }
  }

  private async openMic(call: ActiveCall): Promise<void> {
    const voice = this.voice()
    const modelId = voice?.sttModel
    if (!modelId) {
      void this.end()
      return
    }
    const attempt = ++this.micRun
    const current = (): boolean => this.call === call && this.micRun === attempt
    const sessionId = `live-${createNonSecureContextUuid()}`
    this.owners.set(sessionId, call)
    call.micSession = sessionId
    liveCallStore.setState({ phase: 'starting', modelId })
    try {
      // Buffered from the first sample, so words said while the model loads are heard.
      await this.capture.start({
        bufferAudio: true,
        sessionId,
        microphoneDeviceId: voice.microphoneDeviceId ?? null,
        microphoneDeviceLabel: voice.microphoneDeviceLabel ?? null,
        onCaptureLost: () => {
          if (current()) {
            showMicrophoneDisconnectedToast()
            this.setMuted(true)
          }
        }
      })
      if (!current()) {
        this.owners.delete(sessionId)
        return
      }
      await window.api.speech.startDictation(modelId, captureDictationContext(), sessionId, {
        openMic: true
      })
      if (!current()) {
        void window.api.speech.cancelDictation(sessionId).catch(() => undefined)
        this.owners.delete(sessionId)
        return
      }
      await this.capture.flushBufferedAudio()
      if (current()) {
        liveCallStore.setState({ phase: 'listening' })
      }
    } catch (error) {
      if (!current()) {
        return
      }
      this.capture.stop()
      this.owners.delete(sessionId)
      call.micSession = null
      showDictationStartErrorToast(String(error))
      if (call.heardAnything || call.waiting.length > 0) {
        // The words already heard stay; the call waits muted for another try.
        liveCallStore.setState({ phase: 'muted' })
      } else {
        void this.end()
      }
    }
  }

  /** Closes the capture device now. The words already spoken still arrive, through `lastWords`. */
  private closeMic(call: ActiveCall): Promise<unknown> {
    this.micRun += 1
    this.capture.stop()
    const sessionId = call.micSession
    call.micSession = null
    // Why chained: End right after Mute must also wait for the words of the session Mute is still closing.
    this.closing = Promise.all([this.closing, sessionId && this.lastWords(sessionId)])
    return this.closing
  }

  private async lastWords(sessionId: string): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.stopped.set(sessionId, resolve))
    await window.api.speech.stopDictation(sessionId).catch(() => undefined)
    await Promise.race([stopped, delay(LAST_WORDS_TIMEOUT_MS)])
    this.stopped.delete(sessionId)
    const call = this.owners.get(sessionId)
    this.owners.delete(sessionId)
    // A phrase whose text never came must not hold the turn open.
    if (call && call.micSession === null && !call.kept) {
      call.turn.micClosed()
      this.sync()
    }
  }

  private async finish(): Promise<void> {
    const call = this.call
    if (!call) {
      return
    }
    this.call = null
    const kept = call.waiting.map((turn) => turn.text)
    call.kept = kept
    call.lane.close()
    liveCallStore.setState(IDLE_LIVE_CALL)
    await this.closeMic(call)
    call.turn.endTurn('explicit')
    // Never lost: what the chat did not take goes into its message box.
    keepLiveCallText(call.scopeKey, kept.join(' '))
  }

  private notice(notice: LiveLaneNotice): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer)
    }
    liveCallStore.setState({ notice })
    this.noticeTimer = setTimeout(() => liveCallStore.setState({ notice: null }), NOTICE_MS)
  }

  private sync(): void {
    const call = this.call
    if (!call) {
      return
    }
    liveCallStore.setState({
      // Copied: the turn hands out its own array, which a store would see as unchanged.
      segments: [...call.turn.segments],
      hearing: call.turn.isHearing,
      waiting: call.waiting.map((turn) => turn.text)
    })
  }
}
