import * as path from 'node:path'
import type * as fs from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { readHostFilesStamp, readWorktreePathsDiffStamp } from './worktree-diff-stamp'

const { lstat, readFile, readlink, stat } = vi.hoisted(() => ({
  lstat: vi.fn(),
  readFile: vi.fn(),
  readlink: vi.fn(),
  stat: vi.fn()
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
  lstat,
  readFile,
  readlink,
  stat
}))

const realPlatform = process.platform

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
})

it('invalidates a file stamp after a same-size rewrite with a preserved mtime', async () => {
  const metadata = { mtimeMs: 1_000, size: 5, ino: 42 }
  stat
    .mockResolvedValueOnce({ ...metadata, ctimeMs: 2_000 })
    .mockResolvedValueOnce({ ...metadata, ctimeMs: 3_000 })

  const before = await readHostFilesStamp(['sample.txt'])
  const after = await readHostFilesStamp(['sample.txt'])

  expect(after?.value).not.toBe(before?.value)
  expect(after).toMatchObject({ newestTimestampMs: 3_000 })
})

it.each([
  ['docs/What is this?.md', 'docs\\What is this\uF03F.md'],
  ['docs/plain.md', 'docs\\plain.md'],
  ['docs\\sub\\What is this?.md', 'docs\\sub\\What is this\uF03F.md'],
  ['docs\\sub\\plain.md', 'docs\\sub\\plain.md']
])('stamps %s at the name the WSL share lists', async (gitPath, shareTail) => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  const worktree = String.raw`\\wsl.localhost\Ubuntu\home\u\repo`
  const onShare = `${worktree}\\${shareTail}`
  const notFound = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
  let ctimeMs = 2_000
  readFile.mockImplementation(async (filePath: string) => {
    if (/[\\/]HEAD$/.test(filePath)) {
      return 'a'.repeat(40)
    }
    throw notFound()
  })
  stat.mockImplementation(async () => {
    throw notFound()
  })
  lstat.mockImplementation(async (filePath: string) => {
    if (filePath !== onShare) {
      throw notFound()
    }
    return { mtimeMs: 1_000, ctimeMs, size: 5, ino: 42, isSymbolicLink: () => false }
  })

  const before = await readWorktreePathsDiffStamp(worktree, [gitPath])
  ctimeMs = 3_000
  const after = await readWorktreePathsDiffStamp(worktree, [gitPath])

  expect(before).not.toBeNull()
  expect(after).not.toBeNull()
  expect(after?.value).not.toBe(before?.value)
})

it('invalidates a working-tree diff stamp when a symlink target changes', async () => {
  const worktree = '/tmp/repo'
  const linkFile = path.join(worktree, 'current.json')
  const notFound = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
  let target = 'missing-a.json'

  readFile.mockImplementation(async (filePath: string) => {
    if (/[\\/]HEAD$/.test(filePath)) {
      return 'a'.repeat(40)
    }
    throw notFound()
  })
  stat.mockImplementation(async () => {
    throw notFound()
  })
  lstat.mockImplementation(async (filePath: string) => {
    if (filePath !== linkFile) {
      throw notFound()
    }
    return { mtimeMs: 1_000, ctimeMs: 2_000, size: target.length, ino: 42, isSymbolicLink: () => true }
  })
  readlink.mockImplementation(async (filePath: string) => {
    if (filePath !== linkFile) {
      throw notFound()
    }
    return target
  })

  const before = await readWorktreePathsDiffStamp(worktree, ['current.json'])
  target = 'missing-b.json'
  const after = await readWorktreePathsDiffStamp(worktree, ['current.json'])

  expect(before).not.toBeNull()
  expect(after).not.toBeNull()
  expect(after?.value).not.toBe(before?.value)
})
