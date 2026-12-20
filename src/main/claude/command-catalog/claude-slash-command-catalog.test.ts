import { describe, expect, it } from 'vitest'
import { ClaudeSlashCommandCatalog } from './claude-slash-command-catalog'
import { rewriteClaudeWireCommandText } from './claude-slash-command-descriptors'
import { buildNativeChatPickerItems } from '../../../shared/native-chat/input/composer/native-chat-picker-items'
import { structuredSessionSlashCommands } from '../../../shared/agent-session/view/structured-agent-session-slash-menu'
import { nativeChatSessionSkills } from '../../../shared/native-chat/input/commands/native-chat-skill-visibility'

describe('ClaudeSlashCommandCatalog MCP prompts', () => {
  it('normalizes <server>:<prompt> (MCP) descriptors into picker commands and tracks their wire spelling', () => {
    const catalog = new ClaudeSlashCommandCatalog(undefined, {
      commands: [
        { name: 'help', description: 'Show help', builtin: true },
        {
          name: 'hc:check (MCP)',
          description: 'Run health check',
          argumentHint: '<target>'
        }
      ]
    })

    expect(catalog.commands).toEqual([
      {
        name: 'help',
        kind: 'command',
        kindUnspecified: true,
        description: 'Show help',
        builtin: true
      },
      {
        name: 'hc:check',
        kind: 'command',
        kindUnspecified: true,
        description: 'Run health check',
        argumentHint: '<target>'
      }
    ])
    expect(catalog.wireCommand('hc:check')).toBe('hc:check (MCP)')
    expect(catalog.wireCommand('help')).toBeUndefined()

    const items = buildNativeChatPickerItems(
      structuredSessionSlashCommands('claude', [], catalog.commands),
      [],
      'hc',
      '/',
      nativeChatSessionSkills('claude', catalog.commands)
    )
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'command',
        name: 'hc:check',
        token: '/hc:check',
        description: 'Run health check',
        argumentHint: '<target>'
      })
    )
  })

  it('reconciles system/init mcp__<server>__<prompt> entries with descriptors and classifies late MCP prompts as commands', () => {
    const catalog = new ClaudeSlashCommandCatalog()

    // Descriptors arrive first (commands_changed when MCP connects before turn 1).
    expect(
      catalog.observe({
        type: 'system',
        subtype: 'commands_changed',
        commands: [
          { name: 'help', description: 'Show help', builtin: true },
          { name: 'my-srv:my-prompt (MCP)', description: 'Test prompt' }
        ]
      })
    ).toBe(true)

    // Turn 1 system/init lists the prompt under mcp__<server>__<prompt>.
    expect(
      catalog.observe({
        type: 'system',
        subtype: 'init',
        slash_commands: ['help', 'mcp__my-srv__my-prompt'],
        skills: []
      })
    ).toBe(true)
    expect(catalog.commands).toEqual([
      { name: 'help', kind: 'command', description: 'Show help', builtin: true },
      { name: 'my-srv:my-prompt', kind: 'command', description: 'Test prompt' }
    ])
    expect(catalog.wireCommand('my-srv:my-prompt')).toBe('my-srv:my-prompt (MCP)')

    // A second MCP server connects after system/init: stays a command, not a skill.
    expect(
      catalog.observe({
        type: 'system',
        subtype: 'commands_changed',
        commands: [
          { name: 'help', description: 'Show help', builtin: true },
          { name: 'my-srv:my-prompt (MCP)', description: 'Test prompt' },
          { name: 'hc:status (MCP)', description: 'Check status' }
        ]
      })
    ).toBe(true)
    expect(catalog.commands).toContainEqual({
      name: 'hc:status',
      kind: 'command',
      description: 'Check status'
    })
    expect(catalog.wireCommand('hc:status')).toBe('hc:status (MCP)')
  })

  it('respells unambiguous mcp__ init entries before descriptors arrive and upgrades ambiguous names on adoptInitialization', () => {
    const catalog = new ClaudeSlashCommandCatalog({
      type: 'system',
      subtype: 'init',
      slash_commands: ['help', 'mcp__hc__check', 'mcp__a__b__c'],
      skills: []
    })

    expect(catalog.commands).toEqual([
      { name: 'help', kind: 'command' },
      { name: 'hc:check', kind: 'command' },
      { name: 'mcp__a__b__c', kind: 'command' }
    ])
    expect(catalog.wireCommand('hc:check')).toBe('mcp__hc__check')
    expect(catalog.wireCommand('mcp__a__b__c')).toBeUndefined()

    catalog.adoptInitialization({
      commands: [
        { name: 'help', builtin: true },
        { name: 'hc:check (MCP)', description: 'Run health check' },
        { name: 'a__b:c (MCP)', description: 'Double underscore server' }
      ]
    })

    expect(catalog.commands).toEqual([
      { name: 'help', kind: 'command', builtin: true },
      { name: 'hc:check', kind: 'command', description: 'Run health check' },
      { name: 'a__b:c', kind: 'command', description: 'Double underscore server' }
    ])
    expect(catalog.wireCommand('hc:check')).toBe('hc:check (MCP)')
    expect(catalog.wireCommand('a__b:c')).toBe('a__b:c (MCP)')
  })

  it('keeps non-MCP namesakes on their direct wire spelling and clears removed MCP prompts', () => {
    const catalog = new ClaudeSlashCommandCatalog(undefined, {
      commands: [
        { name: 'hc:check', description: 'Plugin skill' },
        { name: 'hc:check (MCP)', description: 'MCP prompt' },
        { name: 'hc:only-mcp (MCP)', description: 'Only MCP' }
      ]
    })

    expect(catalog.wireCommand('hc:check')).toBeUndefined()
    expect(catalog.wireCommand('hc:only-mcp')).toBe('hc:only-mcp (MCP)')

    // Removing the MCP server drops its wire mapping.
    catalog.observe({
      type: 'system',
      subtype: 'commands_changed',
      commands: [{ name: 'hc:check', description: 'Plugin skill' }]
    })
    expect(catalog.wireCommand('hc:only-mcp')).toBeUndefined()
  })
})

describe('rewriteClaudeWireCommandText', () => {
  const resolve = (name: string) => (name === 'hc:check' ? 'hc:check (MCP)' : undefined)

  it('rewrites normalized MCP prompt invocations while staying idempotent and ignoring non-leading text', () => {
    expect(rewriteClaudeWireCommandText('/hc:check', resolve)).toBe('/hc:check (MCP)')
    expect(rewriteClaudeWireCommandText('/hc:check prod', resolve)).toBe('/hc:check (MCP) prod')
    expect(rewriteClaudeWireCommandText('/hc:check\nmore context', resolve)).toBe(
      '/hc:check (MCP)\nmore context'
    )
    expect(rewriteClaudeWireCommandText('/hc:check (MCP)', resolve)).toBe('/hc:check (MCP)')
    expect(rewriteClaudeWireCommandText('/hc:check (MCP) prod', resolve)).toBe(
      '/hc:check (MCP) prod'
    )
    expect(rewriteClaudeWireCommandText(' /hc:check', resolve)).toBe(' /hc:check')
    expect(rewriteClaudeWireCommandText('/help', resolve)).toBe('/help')
  })
})
