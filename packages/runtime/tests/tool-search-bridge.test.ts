import { describe, expect, test } from 'bun:test'

import type { Credentials, Source } from '../src/contracts'
import { CopilotProvider } from '../src/providers/copilot'
import {
  prepareNativeToolSearchRequest,
  rewriteNativeToolSearchResult,
  rewriteNativeToolSearchStream,
} from '../src/providers/copilot-compatibility/tool-search-bridge'

function makeCredentials(githubToken = 'synthetic-gh'): Credentials {
  const values = new Map<string, string>([['copilot-src', githubToken]])
  return {
    get: (id) => {
      const value = values.get(id)
      if (!value) throw new Error(`Missing credential ${id}`)
      return value
    },
    set: (id, value) => {
      values.set(id, value)
    },
    remove: (id) => {
      values.delete(id)
    },
  }
}

describe('native Responses tool_search bridge', () => {
  test('is a no-op when the payload uses neither tool_search nor defer_loading', () => {
    const payload = {
      model: 'gpt-5.4',
      input: 'hello',
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          parameters: { type: 'object', properties: {} },
        },
      ],
    }
    expect(prepareNativeToolSearchRequest(payload)).toBeNull()
  })

  test('rewrites Turn 1 deferred tools and client tool_search, and restores JSON + SSE responses', async () => {
    const payload: Record<string, unknown> = {
      model: 'gpt-5.4',
      input: 'Find a GitHub tool',
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          parameters: { type: 'object', properties: {} },
        },
        {
          type: 'function',
          name: 'github_list_prs',
          defer_loading: true,
          parameters: { type: 'object', properties: {} },
        },
        {
          type: 'tool_search',
          execution: 'client',
          description: 'Search deferred tools',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
      ],
      tool_choice: { type: 'tool_search' },
    }

    const bridge = prepareNativeToolSearchRequest(payload)
    expect(bridge).not.toBeNull()
    const upstreamTools = bridge!.payload.tools as Array<
      Record<string, unknown>
    >
    expect(upstreamTools.map((t) => t.name)).toEqual([
      'exec_command',
      bridge!.toolSearchAlias,
    ])
    expect(upstreamTools.every((t) => t.type === 'function')).toBe(true)
    expect(bridge!.payload.tool_choice).toEqual({
      type: 'function',
      name: bridge!.toolSearchAlias,
    })

    // Non-streaming JSON response rewriting
    const rewrittenJson = rewriteNativeToolSearchResult(
      {
        id: 'resp_1',
        status: 'completed',
        output: [
          {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: bridge!.toolSearchAlias,
            arguments: '{"query":"github pr"}',
            status: 'completed',
          },
        ],
      },
      bridge!,
    ) as { output: Array<Record<string, unknown>> }

    expect(rewrittenJson.output).toEqual([
      {
        id: 'tsc_1',
        type: 'tool_search_call',
        call_id: 'call_1',
        execution: 'client',
        status: 'completed',
        arguments: { query: 'github pr' },
      },
    ])

    // SSE streaming rewriting: suppresses function_call_arguments.* for tool_search_call,
    // preserves them for normal function calls, and rewrites output items cleanly.
    async function* upstreamStream() {
      yield {
        event: 'response.output_item.added',
        data: JSON.stringify({
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            id: 'fc_search',
            type: 'function_call',
            call_id: 'call_search',
            name: bridge!.toolSearchAlias,
            arguments: '',
            status: 'in_progress',
          },
        }),
      }
      yield {
        event: 'response.function_call_arguments.delta',
        data: JSON.stringify({
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_search',
          output_index: 0,
          delta: '{"query":"github"}',
        }),
      }
      yield {
        event: 'response.function_call_arguments.done',
        data: JSON.stringify({
          type: 'response.function_call_arguments.done',
          item_id: 'fc_search',
          output_index: 0,
          arguments: '{"query":"github"}',
        }),
      }
      yield {
        event: 'response.output_item.done',
        data: JSON.stringify({
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'fc_search',
            type: 'function_call',
            call_id: 'call_search',
            name: bridge!.toolSearchAlias,
            arguments: '{"query":"github"}',
            status: 'completed',
          },
        }),
      }
      yield {
        event: 'response.output_item.added',
        data: JSON.stringify({
          type: 'response.output_item.added',
          output_index: 1,
          item: {
            id: 'fc_exec',
            type: 'function_call',
            call_id: 'call_exec',
            name: 'exec_command',
            arguments: '',
            status: 'in_progress',
          },
        }),
      }
      yield {
        event: 'response.function_call_arguments.delta',
        data: JSON.stringify({
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_exec',
          output_index: 1,
          delta: '{"cmd":"ls"}',
        }),
      }
      yield {
        event: 'response.output_item.done',
        data: JSON.stringify({
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            id: 'fc_exec',
            type: 'function_call',
            call_id: 'call_exec',
            name: 'exec_command',
            arguments: '{"cmd":"ls"}',
            status: 'completed',
          },
        }),
      }
      yield {
        event: 'response.completed',
        data: JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_stream',
            status: 'completed',
            output: [
              {
                id: 'fc_search',
                type: 'function_call',
                call_id: 'call_search',
                name: bridge!.toolSearchAlias,
                arguments: '{"query":"github"}',
                status: 'completed',
              },
              {
                id: 'fc_exec',
                type: 'function_call',
                call_id: 'call_exec',
                name: 'exec_command',
                arguments: '{"cmd":"ls"}',
                status: 'completed',
              },
            ],
          },
        }),
      }
    }

    const outEvents: Array<Record<string, unknown>> = []
    for await (const event of rewriteNativeToolSearchStream(
      upstreamStream(),
      bridge!,
    )) {
      outEvents.push(event as unknown as Record<string, unknown>)
    }

    // No arguments.delta or arguments.done for fc_search, while fc_exec keeps its delta.
    expect(
      outEvents.filter(
        (e) =>
          e.type === 'response.function_call_arguments.delta'
          || e.type === 'response.function_call_arguments.done',
      ),
    ).toHaveLength(1)
    expect(outEvents[0]).toMatchObject({
      type: 'response.output_item.added',
      item: {
        id: 'tsc_search',
        type: 'tool_search_call',
        call_id: 'call_search',
        execution: 'client',
        status: 'in_progress',
        arguments: {},
      },
    })
    expect(outEvents[1]).toMatchObject({
      type: 'response.output_item.done',
      item: {
        id: 'tsc_search',
        type: 'tool_search_call',
        call_id: 'call_search',
        execution: 'client',
        status: 'completed',
        arguments: { query: 'github' },
      },
    })
    const completed = outEvents.at(-1)?.response as {
      output: Array<Record<string, unknown>>
    }
    expect(completed.output[0]).toMatchObject({
      type: 'tool_search_call',
      arguments: { query: 'github' },
    })
    expect(completed.output[1]).toMatchObject({
      type: 'function_call',
      name: 'exec_command',
    })
  })

  test('activates deferred flat + namespaced tools on Turn 2 and rewrites replayed namespace calls on Turn 3', () => {
    const turn2Payload: Record<string, unknown> = {
      model: 'gpt-5.4',
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          parameters: { type: 'object', properties: {} },
        },
        {
          type: 'function',
          name: 'github_list_prs',
          defer_loading: true,
          parameters: { type: 'object', properties: {} },
        },
        { type: 'tool_search', execution: 'client' },
      ],
      input: [
        { type: 'message', role: 'user', content: 'Get issue 42' },
        {
          id: 'tsc_call_1',
          type: 'tool_search_call',
          call_id: 'call_1',
          execution: 'client',
          status: 'completed',
          arguments: { query: 'github issue' },
        },
        {
          type: 'tool_search_output',
          call_id: 'call_1',
          execution: 'client',
          status: 'completed',
          tools: [
            {
              type: 'function',
              name: 'github_list_prs',
              defer_loading: true,
              parameters: { type: 'object', properties: {} },
            },
            {
              type: 'namespace',
              name: 'mcp__github',
              tools: [
                {
                  type: 'function',
                  name: 'get_issue',
                  defer_loading: true,
                  parameters: {
                    type: 'object',
                    properties: { number: { type: 'number' } },
                  },
                },
              ],
            },
          ],
        },
        {
          type: 'function_call',
          call_id: 'call_issue',
          name: 'get_issue',
          namespace: 'mcp__github',
          arguments: '{"number":42}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_issue',
          output: '{"title":"Fixed"}',
        },
      ],
    }

    const bridge = prepareNativeToolSearchRequest(turn2Payload)
    expect(bridge).not.toBeNull()

    const upstreamTools = bridge!.payload.tools as Array<
      Record<string, unknown>
    >
    const flatEntry = Array.from(bridge!.flattenedByAlias.entries()).find(
      ([, orig]) =>
        orig.namespace === 'mcp__github' && orig.name === 'get_issue',
    )
    expect(flatEntry).toBeDefined()
    const [flatAlias] = flatEntry!

    expect(upstreamTools.map((t) => t.name)).toEqual([
      'exec_command',
      bridge!.toolSearchAlias,
      'github_list_prs',
      flatAlias,
    ])
    expect(upstreamTools.every((t) => !('defer_loading' in t))).toBe(true)

    const upstreamInput = bridge!.payload.input as Array<
      Record<string, unknown>
    >
    expect(upstreamInput[1]).toMatchObject({
      type: 'function_call',
      call_id: 'call_1',
      name: bridge!.toolSearchAlias,
      arguments: '{"query":"github issue"}',
    })
    expect(upstreamInput[1]).not.toHaveProperty('id')
    expect(upstreamInput[2]).toMatchObject({
      type: 'function_call_output',
      call_id: 'call_1',
    })
    expect(upstreamInput[3]).toMatchObject({
      type: 'function_call',
      call_id: 'call_issue',
      name: flatAlias,
    })
    expect(upstreamInput[3]).not.toHaveProperty('namespace')

    // When upstream calls the flattened alias, response rewriting restores name + namespace.
    const result = rewriteNativeToolSearchResult(
      {
        id: 'resp_2',
        status: 'completed',
        output: [
          {
            id: 'fc_2',
            type: 'function_call',
            call_id: 'call_issue_2',
            name: flatAlias,
            arguments: '{"number":99}',
            status: 'completed',
          },
        ],
      },
      bridge!,
    ) as { output: Array<Record<string, unknown>> }
    expect(result.output[0]).toMatchObject({
      type: 'function_call',
      call_id: 'call_issue_2',
      name: 'get_issue',
      namespace: 'mcp__github',
      arguments: '{"number":99}',
    })
  })

  test('CopilotProvider.forward integrates the native Responses tool_search bridge and keeps agent initiator on Turn 2', async () => {
    const captured: Array<{
      headers: Headers
      body: Record<string, unknown>
    }> = []

    const provider = new CopilotProvider(
      makeCredentials(),
      async (url, init) => {
        if (url.endsWith('/token')) {
          return Response.json({
            token: 'copilot-jwt',
            refresh_in: 300,
            expires_at: Math.floor(Date.now() / 1000) + 300,
          })
        }
        const headers = new Headers(init?.headers)
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as Record<string, unknown>
        captured.push({ headers, body })

        if (captured.length === 1) {
          const searchTool = (
            body.tools as Array<Record<string, unknown>>
          ).find((t) => t.name === 'tool_search')
          return Response.json({
            id: 'resp_t1',
            status: 'completed',
            output: [
              {
                id: 'fc_1',
                type: 'function_call',
                call_id: 'call_s1',
                name: searchTool?.name ?? 'tool_search',
                arguments: '{"query":"pr"}',
                status: 'completed',
              },
            ],
          })
        }

        const sse = [
          'event: response.output_item.added',
          `data: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_2',
              type: 'function_call',
              call_id: 'call_s2',
              name: 'github_list_prs',
              arguments: '',
              status: 'in_progress',
            },
          })}`,
          '',
          'event: response.output_item.done',
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'fc_2',
              type: 'function_call',
              call_id: 'call_s2',
              name: 'github_list_prs',
              arguments: '{"repo":"acme/app"}',
              status: 'completed',
            },
          })}`,
          '',
          '',
        ].join('\n')
        return new Response(sse, {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    )

    const source: Source = {
      id: 'copilot-src',
      label: 'Copilot',
      kind: 'copilot',
      baseUrl: 'https://api.githubcopilot.com',
      shared: false,
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          protocol: 'responses',
          upstreamProtocol: 'responses',
          supportsTools: true,
        },
      ],
    }

    // Turn 1 (JSON): user initiator, deferred tool omitted, response rewritten to tool_search_call.
    const r1 = await provider.forward(
      source,
      'responses',
      {
        model: 'gpt-5.4',
        input: [{ type: 'message', role: 'user', content: 'List PRs' }],
        tools: [
          {
            type: 'function',
            name: 'github_list_prs',
            defer_loading: true,
            parameters: {
              type: 'object',
              properties: { repo: { type: 'string' } },
            },
          },
          { type: 'tool_search', execution: 'client' },
        ],
      },
      new AbortController().signal,
    )
    expect(r1.status).toBe(200)
    expect(captured[0]?.headers.get('x-initiator')).toBe('user')
    expect(
      (captured[0]?.body.tools as Array<Record<string, unknown>>).map(
        (t) => t.name,
      ),
    ).toEqual(['tool_search'])
    expect(await r1.json()).toMatchObject({
      output: [
        {
          type: 'tool_search_call',
          call_id: 'call_s1',
          execution: 'client',
          arguments: { query: 'pr' },
        },
      ],
    })

    // Turn 2 (SSE): tool_search_output trailing input -> agent initiator (no extra premium charge),
    // deferred tool now active in upstream payload.
    const r2 = await provider.forward(
      source,
      'responses',
      {
        model: 'gpt-5.4',
        stream: true,
        input: [
          { type: 'message', role: 'user', content: 'List PRs' },
          {
            id: 'tsc_call_s1',
            type: 'tool_search_call',
            call_id: 'call_s1',
            execution: 'client',
            status: 'completed',
            arguments: { query: 'pr' },
          },
          {
            type: 'tool_search_output',
            call_id: 'call_s1',
            execution: 'client',
            status: 'completed',
            tools: [
              {
                type: 'function',
                name: 'github_list_prs',
                defer_loading: true,
                parameters: {
                  type: 'object',
                  properties: { repo: { type: 'string' } },
                },
              },
            ],
          },
        ],
        tools: [
          {
            type: 'function',
            name: 'github_list_prs',
            defer_loading: true,
            parameters: {
              type: 'object',
              properties: { repo: { type: 'string' } },
            },
          },
          { type: 'tool_search', execution: 'client' },
        ],
      },
      new AbortController().signal,
    )
    expect(r2.status).toBe(200)
    expect(captured[1]?.headers.get('x-initiator')).toBe('agent')
    expect(
      (captured[1]?.body.tools as Array<Record<string, unknown>>).map(
        (t) => t.name,
      ),
    ).toEqual(['tool_search', 'github_list_prs'])
    const streamBody = await r2.text()
    expect(streamBody).toContain('github_list_prs')
    expect(streamBody).toContain('acme/app')
  })
})
