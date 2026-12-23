import { afterEach, expect, it, vi } from 'vitest'
import { inspectSetupScriptImportCandidates } from './setup-script-imports'

afterEach(() => vi.unstubAllGlobals())

it('offers the decoded Codex script even when a later example contains another setup table', async () => {
  const text = String.raw`[setup]
script = """
printf '%s\\n' \"hello\"
"""
[docs]
example = '''
[setup]
script = "sample"
'''
[actions.build]
command = "build"`

  const candidates = await inspectSetupScriptImportCandidates(async (path) =>
    path === '.codex/environments/environment.toml' ? text : null
  )
  expect(candidates).toEqual([
    {
      provider: 'codex',
      label: 'Codex environment',
      files: ['.codex/environments/environment.toml'],
      setup: String.raw`printf '%s\n' "hello"`,
      unsupportedFields: ['[actions.build]']
    }
  ])
})

it('points Codex path variables at the Orca ones that setup and archive scripts receive', async () => {
  const text = `[setup]
script = '''
cp "$CODEX_SOURCE_TREE_PATH/.env" "$CODEX_WORKTREE_PATH/.env"
echo "$MY_CODEX_WORKTREE_PATH"
'''
[cleanup]
script = 'rm -rf "$CODEX_WORKTREE_PATH/node_modules"'`

  const [candidate] = await inspectSetupScriptImportCandidates(async (path) =>
    path === '.codex/environments/environment.toml' ? text : null
  )
  expect(candidate.setup).toBe(
    'cp "$ORCA_ROOT_PATH/.env" "$ORCA_WORKTREE_PATH/.env"\necho "$MY_CODEX_WORKTREE_PATH"'
  )
  expect(candidate.archive).toBe('rm -rf "$ORCA_WORKTREE_PATH/node_modules"')
})

it.each([
  'CODEX_WORKTREE_PATH="${CODEX_WORKTREE_PATH:-$PWD}" bash child.sh',
  ': "${CODEX_WORKTREE_PATH:=$PWD}"; export CODEX_WORKTREE_PATH; bash child.sh'
])('keeps a Codex variable that the script assigns for a child process: %s', async (script) => {
  const [candidate] = await inspectSetupScriptImportCandidates(async (path) =>
    path === '.codex/environments/environment.toml' ? `[setup]\nscript = '''${script}'''` : null
  )
  expect(candidate.setup).toBe(script)
})

it.each([
  ['darwin', { setup: 'brew bundle', archive: 'make clean-mac', unsupportedFields: [] }],
  ['linux', { setup: 'make deps', archive: 'make clean', unsupportedFields: [] }],
  ['win32', { setup: 'make deps', archive: 'make clean', unsupportedFields: ['[setup.win32]'] }]
])('imports the script that Codex runs on %s', async (platform, expected) => {
  vi.stubGlobal('process', { ...process, platform })
  const text = `[setup]
script = "make deps"
[setup.darwin]
script = "brew bundle"
[setup.linux]
script = ""
[setup.win32]
script = "winget import tools.json"
[cleanup]
script = "make clean"
[cleanup.darwin]
script = "make clean-mac"`

  const [candidate] = await inspectSetupScriptImportCandidates(async (path) =>
    path === '.codex/environments/environment.toml' ? text : null
  )
  expect(candidate).toMatchObject(expected)
})
