import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import {
  COMPUTER_BATCH_REQUEST_TIMEOUT_MS,
  type ComputerBatchRequest,
  type ComputerBatchResult,
  type ComputerBatchStep
} from '../../shared/computer/computer-batch-types'
import { readOrcaCliVersion } from '../cli-version'
import type { RuntimeClient } from '../runtime/client'
import { COMPUTER_SCREEN_TEXT_NOTICE, formatComputerBatchResult } from './computer-batch-format'
import {
  COMPUTER_MCP_INSTRUCTIONS,
  COMPUTER_MCP_PROTOCOL_VERSIONS,
  COMPUTER_MCP_TOOLS
} from './computer-mcp-tools'
import { queryComputerTreeText } from './computer-tree-query'

// A minimal Model Context Protocol server over stdio: newline-delimited JSON-RPC 2.0, tools only.
// One process serves a whole agent session, so no action pays for a CLI start.

type JsonRpcMessage = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

type ToolResult = { content: ToolContent[]; isError?: boolean }

function errorText(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? `${error.code}: `
      : ''
  return `${code}${error instanceof Error ? error.message : String(error)}`
}

function batchContent(
  request: Pick<ComputerBatchRequest, 'steps'>,
  result: ComputerBatchResult
): ToolContent[] {
  const image = result.state?.image
  return [
    { type: 'text', text: formatComputerBatchResult(request, result) },
    ...(image?.data
      ? [{ type: 'image' as const, data: image.data, mimeType: `image/${image.format}` }]
      : [])
  ]
}

export async function runComputerMcpServer(options: {
  client: RuntimeClient
  session?: string
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
}): Promise<void> {
  const { client } = options
  const output = options.output ?? process.stdout
  // Why: the session keys element indexes and tree diffs, so two agents never share them.
  const session = options.session ?? `mcp-${randomUUID()}`
  const running = new Map<string | number, string>()
  const pending = new Set<Promise<void>>()

  const send = (message: Record<string, unknown>): void => {
    output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
  const stop = (runId: string): Promise<unknown> =>
    client.call('computer.cancelRun', { runId }).catch(() => {})

  const runBatch = async (id: string | number, request: ComputerBatchRequest) => {
    const runId = randomUUID()
    running.set(id, runId)
    try {
      const response = await client.call<ComputerBatchResult>(
        'computer.runSteps',
        { ...request, runId, session },
        { timeoutMs: COMPUTER_BATCH_REQUEST_TIMEOUT_MS }
      )
      return response.result
    } catch (error) {
      // Why: a batch the caller gave up on must not go on, or run later when the user answers.
      void stop(runId)
      throw error
    } finally {
      running.delete(id)
    }
  }

  const callTool = async (
    id: string | number,
    params: Record<string, unknown>
  ): Promise<ToolResult> => {
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tool arguments are a JSON object; the runtime schema validates their contents.
          (params.arguments as Record<string, unknown>)
        : {}
    const app = typeof args.app === 'string' ? args.app : undefined
    const windowId = typeof args.window_id === 'number' ? args.window_id : undefined
    if (params.name === 'computer_observe') {
      const request: ComputerBatchRequest = {
        app,
        windowId,
        steps: [{ do: 'observe' }],
        after: { tree: args.tree === 'diff' ? 'diff' : 'full', image: args.image === true }
      }
      const result = await runBatch(id, request)
      const query = typeof args.query === 'string' ? args.query : undefined
      const maxElements = typeof args.max_elements === 'number' ? args.max_elements : undefined
      if (
        result.state &&
        !result.state.isDiff &&
        (query !== undefined || maxElements !== undefined)
      ) {
        result.state.tree = queryComputerTreeText(result.state.tree, { query, maxElements })
      }
      const failed = result.results.find((step) => !step.ok)
      if (failed) {
        return {
          content: [{ type: 'text', text: `${failed.code}: ${failed.note ?? ''}` }],
          isError: true
        }
      }
      // Declined, stopped or held back before the read: nothing was observed.
      if (!result.state && (result.stoppedAt !== undefined || result.interrupted !== undefined)) {
        return {
          content: [{ type: 'text', text: result.stateNote ?? `Stopped: ${result.interrupted}` }],
          isError: true
        }
      }
      const image = result.state?.image
      return {
        content: [
          {
            type: 'text',
            text: result.state
              ? `${COMPUTER_SCREEN_TEXT_NOTICE}\n${result.state.tree}`
              : (result.stateNote ?? 'No state was read.')
          },
          ...(image?.data
            ? [{ type: 'image' as const, data: image.data, mimeType: `image/${image.format}` }]
            : [])
        ]
      }
    }
    if (params.name === 'computer_batch') {
      const after = args.after && typeof args.after === 'object' ? args.after : undefined
      const request: ComputerBatchRequest = {
        app,
        windowId,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the runtime validates every step against its schema before running any.
        steps: (Array.isArray(args.steps) ? args.steps : []) as ComputerBatchStep[],
        ...(typeof args.say === 'string' ? { say: args.say } : {}),
        ...(after ? { after } : {})
      }
      const result = await runBatch(id, request)
      return {
        content: batchContent(request, result),
        isError: result.stoppedAt !== undefined || result.interrupted === 'user_stop'
      }
    }
    return {
      content: [{ type: 'text', text: `Unknown tool ${String(params.name)}` }],
      isError: true
    }
  }

  const handle = (message: JsonRpcMessage): void => {
    const { id, method, params = {} } = message
    if (method === 'notifications/cancelled') {
      const requestId = params.requestId
      const runId =
        typeof requestId === 'string' || typeof requestId === 'number'
          ? running.get(requestId)
          : undefined
      if (runId) {
        void stop(runId)
      }
      return
    }
    if (id === undefined || id === null || typeof method !== 'string') {
      return
    }
    if (method === 'initialize') {
      const requested = params.protocolVersion
      send({
        id,
        result: {
          protocolVersion:
            typeof requested === 'string' && COMPUTER_MCP_PROTOCOL_VERSIONS.includes(requested)
              ? requested
              : COMPUTER_MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-computer', version: readOrcaCliVersion() ?? '0.0.0' },
          instructions: COMPUTER_MCP_INSTRUCTIONS
        }
      })
      return
    }
    if (method === 'ping') {
      send({ id, result: {} })
      return
    }
    if (method === 'tools/list') {
      send({ id, result: { tools: COMPUTER_MCP_TOOLS } })
      return
    }
    if (method === 'tools/call') {
      // Not awaited: a stop for this call arrives as a later message on the same stream.
      const call = callTool(id, params)
        .then(
          (result) => send({ id, result }),
          (error) =>
            send({
              id,
              result: { content: [{ type: 'text', text: errorText(error) }], isError: true }
            })
        )
        .finally(() => pending.delete(call))
      pending.add(call)
      return
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  }

  const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) {
      continue
    }
    try {
      handle(JSON.parse(line))
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } })
    }
  }
  // The agent went away: nothing it started may keep acting.
  await Promise.all([...running.values()].map(stop))
  await Promise.all(pending)
}
