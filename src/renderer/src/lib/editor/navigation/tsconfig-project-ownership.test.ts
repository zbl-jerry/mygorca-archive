import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDefinitionResolutionCache,
  resolveSymbolDefinitions,
  type DefinitionSearchHost
} from './symbol-definition-resolver'
import {
  buildTsconfigAliasCandidates,
  clearTsconfigPathsCache,
  loadWorktreeTsconfigPaths
} from './tsconfig-paths-resolver'
import { selectOwningProjectsForFile } from './tsconfig-project-ownership'

function createHost(files: Record<string, string>): {
  host: DefinitionSearchHost
  pathsExist: ReturnType<typeof vi.fn<(paths: string[]) => Promise<boolean[]>>>
  searchFiles: ReturnType<
    typeof vi.fn<() => Promise<{ files: never[]; totalMatches: number; truncated: boolean }>>
  >
} {
  const pathsExist = vi.fn(async (paths: string[]) => paths.map((p) => p in files))
  const searchFiles = vi.fn(async () => ({ files: [], totalMatches: 0, truncated: false }))
  return {
    host: {
      searchFiles,
      readFile: async (p) => (p in files ? { content: files[p] } : null),
      pathsExist
    },
    pathsExist,
    searchFiles
  }
}

describe('tsconfig project ownership', () => {
  beforeEach(() => {
    clearTsconfigPathsCache()
    clearDefinitionResolutionCache()
  })

  it('scopes @/* imports in referenced monorepo apps to the importing project', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "files": [],
        "references": [{ "path": "./apps/web" }, { "path": "./apps/admin" }]
      }`,
      '/repo/apps/web/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/apps/admin/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/apps/web/src/config.ts': `export const webConfig = 'web'\n`,
      '/repo/apps/admin/src/config.ts': `export const adminConfig = 'admin'\n`,
      '/repo/apps/web/src/web-only.ts': `export const webOnly = true\n`
    }
    const { host, searchFiles } = createHost(files)

    const adminLine = `import { adminConfig } from '@/config'`
    const adminResult = await resolveSymbolDefinitions(
      {
        worktreePath: '/repo',
        filePath: '/repo/apps/admin/src/main.ts',
        relativePath: 'apps/admin/src/main.ts',
        languageId: 'typescript',
        sourceText: `${adminLine}\n`,
        lineText: adminLine,
        lineNumber: 1,
        column: adminLine.indexOf('config') + 1,
        symbolName: 'config'
      },
      host
    )
    expect(adminResult).toHaveLength(1)
    expect(adminResult[0]?.relativePath).toBe('apps/admin/src/config.ts')
    expect(searchFiles).not.toHaveBeenCalled()

    const webOnlyLine = `import { webOnly } from '@/web-only'`
    const webOnlyFromAdmin = await resolveSymbolDefinitions(
      {
        worktreePath: '/repo',
        filePath: '/repo/apps/admin/src/main.ts',
        relativePath: 'apps/admin/src/main.ts',
        languageId: 'typescript',
        sourceText: `${webOnlyLine}\n`,
        lineText: webOnlyLine,
        lineNumber: 1,
        column: webOnlyLine.indexOf('web-only') + 1,
        symbolName: 'web-only'
      },
      host
    )
    expect(webOnlyFromAdmin).toEqual([])
  })

  it('supports multi-target fallback and owning project baseUrl without blocking non-overlapping root aliases', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@shared/*": ["./shared/*"] }
        },
        "references": [{ "path": "./apps/web" }, { "path": "./apps/admin" }]
      }`,
      '/repo/apps/web/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./missing/*", "./src/*"] } }
      }`,
      '/repo/apps/admin/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["./missing/*", "./src/*"] }
        }
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )

    const webCandidates = buildTsconfigAliasCandidates('@/button', config, 'apps/web/src/app.ts')
    expect(webCandidates).toContain('apps/web/missing/button.ts')
    expect(webCandidates).toContain('apps/web/src/button.ts')
    expect(webCandidates).not.toContain('apps/admin/src/button.ts')

    // Owning project baseUrl: "." must beat root baseUrl for bare specifiers...
    expect(buildTsconfigAliasCandidates('features/home', config, 'apps/admin/src/app.ts')[0]).toBe(
      'apps/admin/features/home.ts'
    )
    // ...while still allowing non-overlapping @shared/* from the root tsconfig.
    expect(buildTsconfigAliasCandidates('@shared/env', config, 'apps/admin/src/app.ts')[0]).toBe(
      'shared/env.ts'
    )
  })

  it('follows nested Vite solution-style references (files: [] -> tsconfig.app.json)', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{ "files": [], "references": [{ "path": "./apps/web" }] }`,
      '/repo/apps/web/tsconfig.json': `{
        "files": [],
        "references": [{ "path": "./tsconfig.app.json" }]
      }`,
      '/repo/apps/web/tsconfig.app.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )
    expect(buildTsconfigAliasCandidates('@/view', config, 'apps/web/src/main.ts')[0]).toBe(
      'apps/web/src/view.ts'
    )
  })

  it('inherits paths (${configDir}), include, allowJs, checkJs, and outDir through array extends', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "files": [],
        "references": [{ "path": "./apps/app" }]
      }`,
      '/repo/config/tsconfig.first.json': `{
        "include": ["\${configDir}/src"],
        "compilerOptions": {
          "allowJs": false,
          "outDir": "\${configDir}/dist",
          "paths": { "@/*": ["\${configDir}/wrong/*"] }
        }
      }`,
      '/repo/config/tsconfig.second.json': `{
        "compilerOptions": {
          "checkJs": true,
          "paths": { "@/*": ["\${configDir}/src/*"] }
        }
      }`,
      '/repo/apps/app/tsconfig.json': `{
        "extends": ["../../config/tsconfig.first.json", "../../config/tsconfig.second.json"]
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )

    // Later entry in extends array wins for paths (@/* -> src/*, not wrong/*).
    expect(buildTsconfigAliasCandidates('@/entry', config, 'apps/app/src/main.ts')[0]).toBe(
      'apps/app/src/entry.ts'
    )
    // allowJs: false from first base overrides checkJs: true for JS files.
    expect(selectOwningProjectsForFile(config.projects ?? [], 'apps/app/src/legacy.js')).toEqual([])
    // Inherited outDir is implicitly excluded.
    expect(selectOwningProjectsForFile(config.projects ?? [], 'apps/app/dist/main.ts')).toEqual([])
  })

  it('applies implicit node_modules/outDir exclusions while keeping explicit files entries', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "files": ["excluded-dir/explicit.ts"],
        "include": ["src", "excluded-dir"],
        "exclude": ["excluded-dir"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )
    const projects = config.projects ?? []

    expect(selectOwningProjectsForFile(projects, 'node_modules/pkg/index.ts')).toEqual([])
    expect(selectOwningProjectsForFile(projects, 'excluded-dir/ignored.ts')).toEqual([])
    // Explicit `files` entries are never dropped by `exclude`.
    expect(
      selectOwningProjectsForFile(projects, 'excluded-dir/explicit.ts').map((p) => p.configPath)
    ).toEqual(['tsconfig.json'])
  })

  it('honors allowJs, checkJs, and jsconfig.json for extensionless include patterns', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{
        "files": [],
        "references": [
          { "path": "./packages/ts-only" },
          { "path": "./packages/allow-js" },
          { "path": "./packages/check-js" },
          { "path": "./packages/js-proj/jsconfig.json" }
        ]
      }`,
      '/repo/packages/ts-only/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/packages/allow-js/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "allowJs": true, "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/packages/check-js/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "checkJs": true, "paths": { "@/*": ["./src/*"] } }
      }`,
      '/repo/packages/js-proj/jsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`
    }
    const config = await loadWorktreeTsconfigPaths('/repo', async (p) =>
      p in files ? { content: files[p] } : null
    )
    const projects = config.projects ?? []

    expect(selectOwningProjectsForFile(projects, 'packages/ts-only/src/main.js')).toEqual([])
    expect(
      selectOwningProjectsForFile(projects, 'packages/allow-js/src/main.js').map(
        (p) => p.configPath
      )
    ).toEqual(['packages/allow-js/tsconfig.json'])
    expect(
      selectOwningProjectsForFile(projects, 'packages/check-js/src/main.js').map(
        (p) => p.configPath
      )
    ).toEqual(['packages/check-js/tsconfig.json'])
    expect(
      selectOwningProjectsForFile(projects, 'packages/js-proj/src/main.js').map((p) => p.configPath)
    ).toEqual(['packages/js-proj/jsconfig.json'])
    expect(buildTsconfigAliasCandidates('@/util', config, 'packages/allow-js/src/main.js')[0]).toBe(
      'packages/allow-js/src/util.ts'
    )
    expect(buildTsconfigAliasCandidates('@/util', config, 'packages/check-js/src/main.js')[0]).toBe(
      'packages/check-js/src/util.ts'
    )
    expect(buildTsconfigAliasCandidates('@/util', config, 'packages/js-proj/src/main.js')[0]).toBe(
      'packages/js-proj/src/util.ts'
    )
  })

  it('discovers unreferenced ancestor tsconfig.json and caches negative probes via batched pathsExist', async () => {
    const files: Record<string, string> = {
      '/repo/tsconfig.json': `{ "files": [] }`,
      '/repo/packages/unreferenced/tsconfig.json': `{
        "include": ["src"],
        "compilerOptions": { "paths": { "@/*": ["./src/*"] } }
      }`
    }
    const { host, pathsExist } = createHost(files)

    const hit = await loadWorktreeTsconfigPaths('/repo', host.readFile, 'local', {
      importerRelativePath: 'packages/unreferenced/src/index.ts',
      pathsExist
    })
    expect(
      buildTsconfigAliasCandidates('@/mod', hit, 'packages/unreferenced/src/index.ts')[0]
    ).toBe('packages/unreferenced/src/mod.ts')
    expect(pathsExist).toHaveBeenCalledTimes(1)

    // Second lookup in same dir hits ancestor probe + graph cache without calling pathsExist again.
    await loadWorktreeTsconfigPaths('/repo', host.readFile, 'local', {
      importerRelativePath: 'packages/unreferenced/src/other.ts',
      pathsExist
    })
    expect(pathsExist).toHaveBeenCalledTimes(1)

    // Negative probe in a directory with no nested tsconfig is also cached.
    await loadWorktreeTsconfigPaths('/repo', host.readFile, 'local', {
      importerRelativePath: 'misc/deep/file.ts',
      pathsExist
    })
    expect(pathsExist).toHaveBeenCalledTimes(2)
    await loadWorktreeTsconfigPaths('/repo', host.readFile, 'local', {
      importerRelativePath: 'misc/deep/another.ts',
      pathsExist
    })
    expect(pathsExist).toHaveBeenCalledTimes(2)
  })
})
