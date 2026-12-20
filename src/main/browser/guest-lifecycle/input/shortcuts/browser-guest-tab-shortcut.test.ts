import { describe, expect, it } from 'vitest'
import {
  matchesGuestReboundWorktreeChord,
  matchesGuestTabShortcut
} from './browser-guest-tab-shortcut'

describe('matchesGuestTabShortcut', () => {
  it('leaves composition and dead-key chords with the page', () => {
    const keybindings = { 'tabGroup.toggleMaximize': ['Alt+E'] }
    expect(
      matchesGuestTabShortcut({ key: 'Dead', code: 'KeyE', alt: true }, 'darwin', keybindings, true)
    ).toBe(false)
    expect(
      matchesGuestTabShortcut(
        { key: 'e', code: 'KeyE', alt: true, isComposing: true },
        'darwin',
        keybindings,
        true
      )
    ).toBe(false)
    expect(
      matchesGuestTabShortcut(
        { key: 'e', code: 'KeyE', alt: true, isComposing: false },
        'darwin',
        keybindings,
        true
      )
    ).toBe(true)
  })
})

describe('matchesGuestReboundWorktreeChord', () => {
  it('leaves a rebound chord that types a character with the page', () => {
    const macOptionJ = { key: '∆', code: 'KeyJ', alt: true }
    expect(
      matchesGuestReboundWorktreeChord(macOptionJ, 'darwin', {
        'worktree.navigateDown': ['Alt+J']
      })
    ).toBe(false)
    const altGrQ = { key: '@', code: 'KeyQ', alt: true, control: true }
    expect(
      matchesGuestReboundWorktreeChord(altGrQ, 'win32', {
        'worktree.navigateDown': ['Ctrl+Alt+Q']
      })
    ).toBe(false)
  })

  it('leaves a rebound chord pressed during IME composition with the page', () => {
    const input = { key: 'K', code: 'KeyK', meta: true, shift: true, isComposing: true }
    const keybindings = { 'worktree.navigateUp': ['Mod+Shift+K'] }
    expect(matchesGuestReboundWorktreeChord(input, 'darwin', keybindings)).toBe(false)
    expect(
      matchesGuestReboundWorktreeChord({ ...input, isComposing: false }, 'darwin', keybindings)
    ).toBe(true)
  })
})
