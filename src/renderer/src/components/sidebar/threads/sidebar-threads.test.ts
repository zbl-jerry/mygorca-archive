import { expect, it } from 'vitest'
import type { TerminalTab } from '../../../../../shared/workspace-layout/terminal-tab-types'
import { terminalThreadTitle } from './sidebar-threads'

const tab: TerminalTab = {
  id: 'tab',
  ptyId: null,
  worktreeId: 'worktree',
  title: 'Terminal 1',
  defaultTitle: 'Terminal 1',
  customTitle: null,
  color: null,
  sortOrder: 0,
  createdAt: 0
}

it('names a terminal thread from its session, then its own title instead of the placeholder', () => {
  expect(
    terminalThreadTitle(
      {
        ...tab,
        aiVaultTitle: {
          agent: 'claude',
          sessionId: 'session',
          title: 'Rust 敏感词检测服务',
          kind: 'named'
        }
      },
      'claude',
      false
    )
  ).toBe('Rust 敏感词检测服务')
  expect(terminalThreadTitle({ ...tab, title: '编辑器光标回退定位问题' }, 'claude', false)).toBe(
    '编辑器光标回退定位问题'
  )
  expect(terminalThreadTitle({ ...tab, generatedTitle: 'Generated title' }, 'claude', true)).toBe(
    'Generated title'
  )
  expect(terminalThreadTitle({ ...tab, generatedTitle: 'Generated title' }, 'claude', false)).toBe(
    ''
  )
  expect(terminalThreadTitle(tab, 'claude', false)).toBe('')
})
