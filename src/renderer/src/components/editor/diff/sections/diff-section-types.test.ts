import { describe, expect, it } from 'vitest'
import { isEditableDiffSection } from './diff-section-types'

describe('isEditableDiffSection', () => {
  it('marks unstaged symlink diff sections read-only while keeping regular unstaged files editable', () => {
    expect(
      isEditableDiffSection({
        area: 'unstaged',
        diffResult: {
          kind: 'text',
          originalContent: 'old-target',
          modifiedContent: 'new-target',
          originalIsBinary: false,
          modifiedIsBinary: false,
          modifiedIsSymlink: true
        }
      })
    ).toBe(false)

    expect(
      isEditableDiffSection({
        area: 'unstaged',
        diffResult: {
          kind: 'text',
          originalContent: 'old',
          modifiedContent: 'new',
          originalIsBinary: false,
          modifiedIsBinary: false
        }
      })
    ).toBe(true)
  })
})
