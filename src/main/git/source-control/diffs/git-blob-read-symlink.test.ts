import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readWorkingTreeFile } from './git-blob-read'

let tempDir: string | null = null

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

describe('readWorkingTreeFile symlink handling', () => {
  it('reads symlink target text instead of following into the target file body', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'orca-symlink-diff-'))
    const targetPath = path.join(tempDir, 'prod.json')
    const linkPath = path.join(tempDir, 'current.json')
    await writeFile(targetPath, '{"env":"production","secret":"do-not-inline"}\n', 'utf8')
    await symlink('prod.json', linkPath)

    const blob = await readWorkingTreeFile(linkPath)

    expect(blob).toEqual({
      content: 'prod.json',
      isBinary: false,
      exists: true,
      isSymlink: true
    })
  })

  it('reads dangling symlink target text instead of reporting deletion', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'orca-symlink-dangling-'))
    const linkPath = path.join(tempDir, 'broken-link')
    await symlink('missing-target.txt', linkPath)

    const blob = await readWorkingTreeFile(linkPath)

    expect(blob).toEqual({
      content: 'missing-target.txt',
      isBinary: false,
      exists: true,
      isSymlink: true
    })
  })
})
