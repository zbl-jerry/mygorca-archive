import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isConfirmedMissingFileError } from './monaco-navigation-context'
import { clearDefinitionResolutionCache } from './symbol-definition-resolver'
import {
  buildTsconfigAliasCandidates,
  clearTsconfigPathsCache,
  loadWorktreeTsconfigPaths
} from './tsconfig-paths-resolver'

describe('tsconfig project loader invariants', () => {
  beforeEach(() => {
    clearTsconfigPathsCache()
    clearDefinitionResolutionCache()
  })

  it('keeps alias and baseUrl lookup isolated to the owning project', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@shared/*": ["./root-shared/*"] }
        },
        "references": [{ "path": "./apps/web" }, { "path": "./apps/admin" }]
      }`,
      '/repo/apps/web/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@web-only/*": ["./src/*"] } }
      }`,
      '/repo/apps/admin/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/apps/ext/tsconfig.json': `{
        "extends": "../../tsconfig.json",
        "include": ["src"]
      }`
    }
    const readFile = async (p: string) => (p in files ? { content: files[p] } : null)
    const config = await loadWorktreeTsconfigPaths('/repo', readFile)
    expect(buildTsconfigAliasCandidates('@web-only/x', config, 'apps/admin/src/page.ts')).toEqual(
      []
    )
    expect(buildTsconfigAliasCandidates('@shared/x', config, 'apps/admin/src/page.ts')).toEqual([])
    expect(buildTsconfigAliasCandidates('features/home', config, 'apps/admin/src/page.ts')).toEqual(
      []
    )

    files['/repo/tsconfig.json'] = `{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@shared/*": ["./root-shared/*"] }
      },
      "references": [{ "path": "./apps/ext" }]
    }`
    clearTsconfigPathsCache()
    const extended = await loadWorktreeTsconfigPaths('/repo', readFile)
    expect(buildTsconfigAliasCandidates('@shared/x', extended, 'apps/ext/src/page.ts')[0]).toBe(
      'root-shared/x.ts'
    )
  })

  it('selects only the single best-matching alias rule inside an owning project', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": {
          "paths": {
            "@/special": ["./exact/special"],
            "@/*": ["./src/*"]
          }
        }
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )
    const candidates = buildTsconfigAliasCandidates('@/special', config, 'src/main.ts')
    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.every((path) => path.startsWith('exact/special'))).toBe(true)
  })

  it('checks nearer configs before accepting a farther cached ancestor', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{ "files": [] }`,
      '/repo/apps/admin/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/apps/admin/src/special/tsconfig.json': `{
        "include": ["."],
        "compilerOptions": { "paths": { "@/*": ["./local/*"] } }
      }`
    }
    const readFile = async (p: string) => (p in files ? { content: files[p] } : null)
    const probePathsExist = vi.fn(async (paths: string[]) => paths.map((p) => p in files))

    const farther = await loadWorktreeTsconfigPaths('/repo', readFile, 'local', {
      importerRelativePath: 'apps/admin/src/other/page.ts',
      probePathsExist
    })
    expect(buildTsconfigAliasCandidates('@/util', farther, 'apps/admin/src/other/page.ts')[0]).toBe(
      'apps/admin/src/util.ts'
    )

    const nearer = await loadWorktreeTsconfigPaths('/repo', readFile, 'local', {
      importerRelativePath: 'apps/admin/src/special/page.ts',
      probePathsExist
    })
    expect(
      buildTsconfigAliasCandidates('@/util', nearer, 'apps/admin/src/special/page.ts')[0]
    ).toBe('apps/admin/src/special/local/util.ts')

    const passive = await loadWorktreeTsconfigPaths('/repo', readFile, 'local', {
      importerRelativePath: 'apps/admin/src/unprobed/page.ts',
      probePathsExist,
      passive: true
    })
    expect(
      buildTsconfigAliasCandidates('@/util', passive, 'apps/admin/src/unprobed/page.ts')[0]
    ).toBe('apps/admin/src/util.ts')
    expect(passive.incomplete).toBe(true)
  })

  it('gives tsconfig.json precedence over an adjacent jsconfig.json regardless of load order', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{ "files": [], "references": [{ "path": "./apps/admin" }] }`,
      '/repo/apps/admin/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./ts-src/*"] } }
      }`,
      '/repo/apps/admin/jsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./js-src/*"] } }
      }`
    }
    const readFile = async (p: string) => (p in files ? { content: files[p] } : null)
    const pathsExist = async (paths: string[]) => paths.map((p) => p in files)
    const tsConfig = await loadWorktreeTsconfigPaths('/repo', readFile, 'local', {
      importerRelativePath: 'apps/admin/src/page.ts',
      pathsExist
    })
    expect(buildTsconfigAliasCandidates('@/u', tsConfig, 'apps/admin/src/page.ts')[0]).toBe(
      'apps/admin/ts-src/u.ts'
    )
    const jsConfig = await loadWorktreeTsconfigPaths('/repo', readFile, 'local', {
      importerRelativePath: 'apps/admin/src/legacy.js',
      pathsExist
    })
    expect(buildTsconfigAliasCandidates('@/u', jsConfig, 'apps/admin/src/legacy.js')[0]).toBe(
      'apps/admin/js-src/u.ts'
    )
  })

  it('marks truncated reference graphs incomplete while keeping exact-fit graphs cacheable', async () => {
    const makeRefs = (count: number) => {
      const files: Record<string, string> = {
        '/repo/tsconfig.json': JSON.stringify({
          files: [],
          references: Array.from({ length: count }, (_, i) => ({
            path: i === count - 1 ? `./pkgs/p${i}/tsconfig.app.json` : `./pkgs/p${i}`
          }))
        })
      }
      for (let i = 0; i < count; i += 1) {
        const key =
          i === count - 1 ? `/repo/pkgs/p${i}/tsconfig.app.json` : `/repo/pkgs/p${i}/tsconfig.json`
        files[key] = JSON.stringify({
          include: ['src'],
          compilerOptions: { paths: { '@/*': ['./src/*'] } }
        })
      }
      return files
    }

    const exactFiles = makeRefs(31)
    let exactReads = 0
    const exact = await loadWorktreeTsconfigPaths('/repo', async (p) => {
      exactReads += 1
      return p in exactFiles ? { content: exactFiles[p] } : null
    })
    expect(exact.incomplete).toBeFalsy()
    const readsAfterExact = exactReads
    await loadWorktreeTsconfigPaths('/repo', async (p) => {
      exactReads += 1
      return p in exactFiles ? { content: exactFiles[p] } : null
    })
    expect(exactReads).toBe(readsAfterExact)

    clearTsconfigPathsCache()
    const overflowFiles = makeRefs(32)
    const overflow = await loadWorktreeTsconfigPaths(
      '/repo',
      async (p) => (p in overflowFiles ? { content: overflowFiles[p] } : null),
      'local',
      { importerRelativePath: 'pkgs/p31/src/main.ts' }
    )
    expect(overflow.incomplete).toBe(true)
    expect(buildTsconfigAliasCandidates('@/x', overflow, 'pkgs/p31/src/main.ts')).toEqual([])

    clearTsconfigPathsCache()
    const deepFiles: Record<string, string> = {
      '/deep/tsconfig.json': `{ "files": [], "references": [{ "path": "./r1" }] }`,
      '/deep/r1/tsconfig.json': `{ "files": [], "references": [{ "path": "../r2" }] }`,
      '/deep/r2/tsconfig.json': `{ "files": [], "references": [{ "path": "../r3" }] }`,
      '/deep/r3/tsconfig.json': `{ "files": [], "references": [{ "path": "../r4" }] }`,
      '/deep/r4/tsconfig.json': `{ "include": ["src"] }`
    }
    const deep = await loadWorktreeTsconfigPaths('/deep', async (p) =>
      p in deepFiles ? { content: deepFiles[p] } : null
    )
    expect(deep.incomplete).toBe(true)
  })

  it('distinguishes confirmed ENOENT from transport failures and caches jsconfig.json cleanly', async () => {
    expect(isConfirmedMissingFileError({ code: 'ENOENT' })).toBe(true)
    expect(isConfirmedMissingFileError(new Error('ENOENT: no such file or directory'))).toBe(true)
    expect(isConfirmedMissingFileError(new Error('ENOTDIR: not a directory'))).toBe(true)
    expect(isConfirmedMissingFileError(new Error('Worktree not found'))).toBe(false)
    expect(isConfirmedMissingFileError(new Error('EACCES: permission denied'))).toBe(false)
    expect(isConfirmedMissingFileError(new Error('request timeout'))).toBe(false)

    let reads = 0
    const first = await loadWorktreeTsconfigPaths('/js-only', async (p) => {
      reads += 1
      return p === '/js-only/jsconfig.json'
        ? { content: `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }` }
        : null
    })
    expect(first.incomplete).toBeFalsy()
    expect(buildTsconfigAliasCandidates('@/x', first)[0]).toBe('src/x.ts')
    const afterFirst = reads
    await loadWorktreeTsconfigPaths('/js-only', async () => {
      reads += 1
      return null
    })
    expect(reads).toBe(afterFirst)
  })

  it('deduplicates repeated extends, bounds distinct extends, and still loads references', async () => {
    const dupFiles: Record<string, string> = {
      '/dup/tsconfig.json': JSON.stringify({
        extends: Array.from({ length: 1000 }, () => './base.json'),
        include: ['src']
      }),
      '/dup/base.json': `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`
    }
    let baseReads = 0
    const dup = await loadWorktreeTsconfigPaths('/dup', async (p) => {
      if (p === '/dup/base.json') {
        baseReads += 1
      }
      return p in dupFiles ? { content: dupFiles[p] } : null
    })
    expect(baseReads).toBe(1)
    expect(buildTsconfigAliasCandidates('@/x', dup, 'src/main.ts')[0]).toBe('src/x.ts')

    clearTsconfigPathsCache()
    const manyFiles: Record<string, string> = {
      '/many/tsconfig.json': JSON.stringify({
        extends: Array.from({ length: 10 }, (_, i) => `./b${i}.json`),
        references: [{ path: './apps/web' }]
      }),
      '/many/apps/web/tsconfig.json': `{ "include": ["src"], "compilerOptions": { "paths": { "@web/*": ["./src/*"] } } }`
    }
    let distinctBaseReads = 0
    for (let i = 0; i < 10; i += 1) {
      manyFiles[`/many/b${i}.json`] = `{}`
    }
    const many = await loadWorktreeTsconfigPaths('/many', async (p) => {
      if (/\/b\d+\.json$/.test(p)) {
        distinctBaseReads += 1
      }
      return p in manyFiles ? { content: manyFiles[p] } : null
    })
    expect(distinctBaseReads).toBe(8)
    expect(many.incomplete).toBe(true)
    expect(buildTsconfigAliasCandidates('@web/x', many, 'apps/web/src/main.ts')[0]).toBe(
      'apps/web/src/x.ts'
    )
  })
})
