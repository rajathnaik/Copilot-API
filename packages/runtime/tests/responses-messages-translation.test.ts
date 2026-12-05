import { describe, expect, test } from 'bun:test'

import type { AnthropicResponse } from '../src/providers/copilot-compatibility/anthropic'
import type {
  ResponseInputItem,
  ResponsesPayload,
  ResponseStreamEvent,
} from '../src/providers/copilot-compatibility/responses'
import {
  translateToAnthropic,
  translateToOpenAI,
} from '../src/providers/copilot-compatibility/chat-translation'
import { prepareNativeResponsesInput } from '../src/providers/copilot-compatibility/cross-model-history'
import { requestContext } from '../src/providers/copilot-compatibility/context'
import {
  buildOutputFormatInstruction,
  createMessagesBackedResponsesResult,
  decodeMessagesCompaction,
  encodeMessagesCompaction,
  MESSAGES_COMPACTION_PREFIX,
  MESSAGES_TOOL_CALL_TIPS,
  translateAnthropicToResponses,
  translateResponsesToMessages,
} from '../src/providers/copilot-compatibility/messages-translation'
import {
  responsesResultToStreamEvents,
  translateMessagesStream,
} from '../src/providers/copilot-compatibility/messages-stream-translation'
import {
  decodeReasoningSignature,
  encodeReasoningSignature,
} from '../src/providers/copilot-compatibility/reasoning-signature'

const translate = (
  payload: Omit<ResponsesPayload, 'model'>,
  options?: { toolCallTips?: boolean },
) =>
  translateResponsesToMessages(
    { model: 'claude-sonnet-4.6', ...payload },
    { model: 'claude-sonnet-4.6', ...options },
  )

const translateWithTips = (payload: Omit<ResponsesPayload, 'model'>) =>
  translate(payload, { toolCallTips: true })

const trailingUserMessageText = (
  translation: ReturnType<typeof translate>,
): string => {
  const lastMessage = translation.messagesPayload.messages.at(-1)
  expect(lastMessage?.role).toBe('user')
  if (!lastMessage || !Array.isArray(lastMessage.content)) {
    throw new Error('Expected the trailing message to carry block content')
  }
  return lastMessage.content
    .map((block) => ('text' in block ? block.text : ''))
    .join('')
}

const expectCanonicalBase64 = (value: string | undefined) => {
  expect(value).toBeTruthy()
  if (!value) return
  expect(Buffer.from(value, 'base64').toString('base64')).toBe(value)
}

describe('Responses Lite to Messages translation', () => {
  test('includes yielded execution resume guidance in tool call tips', () => {
    expect(MESSAGES_TOOL_CALL_TIPS).toContain(
      '- Yielded execution is not truncated output. Resume a running `cell_id` with `functions.wait`, and a live `session_id` with `tools.write_stdin`, until the command reaches a terminal result.',
    )
  })

  test('includes aborted exec retry guidance in tool call tips', () => {
    expect(MESSAGES_TOOL_CALL_TIPS).toContain(
      '- If `functions__exec` returns `aborted`, retry at most 3 times. After 3 failures, terminate immediately and inform the user that `functions__exec` is unavailable.',
    )
  })

  test('prefers request session affinity for metadata user id', () => {
    const result = requestContext.run(
      {
        parentSessionId: undefined,
        sessionAffinity: ' request-session ',
        startTime: Date.now(),
        traceId: 'trace-123',
        userAgent: 'test',
      },
      () =>
        translate({
          input: 'Hello',
          metadata: { user_id: 'metadata-user' },
          prompt_cache_key: 'prompt-cache-user',
          safety_identifier: 'safety-user',
        }),
    )

    expect(result.messagesPayload.metadata).toEqual({
      user_id: 'request-session',
    })
  })

  test('ignores blank session affinity and preserves payload fallbacks', () => {
    const results = requestContext.run(
      {
        parentSessionId: undefined,
        sessionAffinity: '   ',
        startTime: Date.now(),
        traceId: 'trace-123',
        userAgent: 'test',
      },
      () => [
        translate({
          input: 'Hello',
          metadata: { user_id: 'metadata-user' },
          prompt_cache_key: 'prompt-cache-user',
          safety_identifier: 'safety-user',
        }),
        translate({
          input: 'Hello',
          metadata: { user_id: '   ' },
          prompt_cache_key: 'prompt-cache-user',
          safety_identifier: 'safety-user',
        }),
        translate({
          input: 'Hello',
          prompt_cache_key: 'prompt-cache-user',
          safety_identifier: '   ',
        }),
        translate({ input: 'Hello' }),
      ],
    )

    expect(results.map((result) => result.messagesPayload.metadata)).toEqual([
      { user_id: 'metadata-user' },
      { user_id: 'safety-user' },
      { user_id: 'prompt-cache-user' },
      undefined,
    ])
  })

  test('groups the first five developer prompts into two system blocks', () => {
    const result = translateWithTips({
      instructions: 'Base instructions',
      input: [
        { role: 'developer', content: 'Developer one', type: 'message' },
        {
          role: 'developer',
          content: [
            { type: 'input_text', text: 'Developer two, part one' },
            { type: 'input_text', text: 'Developer two, part two' },
          ],
          type: 'message',
        },
        { role: 'developer', content: 'Developer three', type: 'message' },
        { role: 'developer', content: 'Developer four', type: 'message' },
        { role: 'developer', content: 'Developer five', type: 'message' },
        { role: 'developer', content: 'Developer six', type: 'message' },
        { role: 'user', content: 'First user message', type: 'message' },
        { role: 'user', content: 'Second user message', type: 'message' },
      ],
    })

    expect(result.messagesPayload.system).toEqual([
      { type: 'text', text: 'Base instructions' },
      { type: 'text', text: 'Developer one' },
      {
        type: 'text',
        text:
          [
            'Developer two, part one',
            'Developer two, part two',
            'Developer three',
            'Developer four',
            'Developer five',
          ].join('\n\n')
          + '\n\n'
          + MESSAGES_TOOL_CALL_TIPS,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: 'First user message' },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Second user message',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('adds ephemeral cache_control to the last system block and the tail block of the last user message', () => {
    const result = translateWithTips({
      instructions: 'Base instructions',
      input: [
        { role: 'user', content: 'First user message', type: 'message' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Second user, part one' },
            { type: 'input_text', text: 'Second user, part two' },
          ],
          type: 'message',
        },
      ],
    })

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: 'First user message' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Second user, part one' },
          {
            type: 'text',
            text: 'Second user, part two',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('appends tool call tips to string input when enabled', () => {
    const result = translate(
      { instructions: 'Base instructions', input: 'Hello' },
      { toolCallTips: true },
    )

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: 'ephemeral' },
      },
    ])
  })

  test('omits tool call tips unless enabled', () => {
    const result = translate({
      instructions: 'Base instructions',
      input: [{ role: 'user', content: 'Hello', type: 'message' }],
    })

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: 'Base instructions',
        cache_control: { type: 'ephemeral' },
      },
    ])
  })

  test('adds a dedicated system block for tool call tips when no prompt exists', () => {
    const result = translate(
      { input: [{ role: 'user', content: 'Hello', type: 'message' }] },
      { toolCallTips: true },
    )

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: MESSAGES_TOOL_CALL_TIPS,
        cache_control: { type: 'ephemeral' },
      },
    ])
  })

  test('leaves a trailing empty content array without cache_control', () => {
    const result = translate({
      input: [{ role: 'user', content: [], type: 'message' }],
    })

    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: [] },
    ])
  })

  test('marks the final user message even when a thinking block trails', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'What is 2 + 2?', type: 'message' },
        {
          id: 'reasoning-1',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Calculate the sum.' }],
          encrypted_content: 'reasoning-signature',
        },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'What is 2 + 2?',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Calculate the sum.',
            signature: 'reasoning-signature',
          },
        ],
      },
    ])
    const lastMessage = result.messagesPayload.messages.at(-1)
    if (!lastMessage || !Array.isArray(lastMessage.content)) {
      throw new Error('Expected the trailing message to carry block content')
    }
    expect(lastMessage.content.at(-1)).not.toHaveProperty('cache_control')
  })

  test('converts developer messages after the first user to user messages', () => {
    const result = translateWithTips({
      input: [
        { role: 'developer', content: 'Initial developer', type: 'message' },
        { role: 'user', content: 'First user message', type: 'message' },
        { role: 'developer', content: 'Later developer', type: 'message' },
        {
          role: 'developer',
          content: [
            { type: 'input_text', text: 'Later developer, part one' },
            { type: 'input_text', text: 'Later developer, part two' },
            {
              type: 'input_image',
              image_url: 'data:image/png;base64,aGVsbG8=',
              detail: 'auto',
            },
          ],
          type: 'message',
        },
        { role: 'user', content: 'Second user message', type: 'message' },
      ],
    })

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: `Initial developer\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: 'First user message' },
      { role: 'user', content: 'Later developer' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Later developer, part one' },
          { type: 'text', text: 'Later developer, part two' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'aGVsbG8=',
            },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Second user message',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('translates agent messages and later developer messages to user', () => {
    const result = translateWithTips({
      input: [
        { role: 'developer', content: 'Initial developer', type: 'message' },
        {
          id: 'amsg-1',
          type: 'agent_message',
          author: 'agent-a',
          recipient: 'agent-b',
          content: [
            { type: 'input_text', text: 'Agent handoff' },
            {
              type: 'encrypted_content',
              encrypted_content: 'encrypted-handoff',
            },
          ],
        },
        { role: 'developer', content: 'Later developer', type: 'message' },
      ],
    })

    expect(result.messagesPayload.system).toEqual([
      {
        type: 'text',
        text: `Initial developer\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Agent handoff' },
          { type: 'text', text: 'encrypted-handoff' },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Later developer',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('keeps initial developer prompts when replaying a compaction', () => {
    const result = translateWithTips({
      input: [
        { role: 'developer', content: 'Developer one', type: 'message' },
        { role: 'developer', content: 'Developer two', type: 'message' },
        {
          id: 'cmp-1',
          type: 'compaction',
          encrypted_content: encodeMessagesCompaction('Existing handoff'),
        },
        { role: 'user', content: 'Continue', type: 'message' },
      ],
    })

    expect(result.messagesPayload.system).toEqual([
      { type: 'text', text: 'Developer one' },
      {
        type: 'text',
        text: `Developer two\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content:
          'The previous conversation was compacted. Continue from this handoff summary:\n\nExisting handoff',
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Continue',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('encodes compaction content as canonical Base64', () => {
    const summary = 'Existing handoff'
    const encoded = encodeMessagesCompaction(summary)
    const legacy = `${MESSAGES_COMPACTION_PREFIX}${Buffer.from(summary, 'utf8').toString('base64url')}`

    expectCanonicalBase64(encoded)
    expect(decodeMessagesCompaction(encoded)).toBe(summary)
    expect(decodeMessagesCompaction(legacy)).toBe(summary)
    expect(decodeMessagesCompaction('not base64')).toBeNull()
  })

  test('omits tool_choice without registered tools and preserves the request', () => {
    const choices: Array<NonNullable<ResponsesPayload['tool_choice']>> = [
      'auto',
      'none',
      'required',
      { type: 'function', name: 'getWeather' },
      { type: 'custom', name: 'apply_patch' },
    ]

    for (const tools of [undefined, null, []]) {
      for (const toolChoice of choices) {
        const payload: ResponsesPayload = {
          model: 'claude-sonnet-4.6',
          input: 'Hello',
          tools,
          tool_choice: toolChoice,
        }
        const result = translateResponsesToMessages(payload, {
          model: payload.model,
        })

        expect(result.messagesPayload.tools).toBeUndefined()
        expect(result.messagesPayload.tool_choice).toBeUndefined()
        expect(
          JSON.parse(JSON.stringify(result.messagesPayload)),
        ).not.toHaveProperty('tool_choice')
        expect(payload.tool_choice).toEqual(toolChoice)
        expect(result.originalPayload.tool_choice).toEqual(toolChoice)
      }
    }
  })

  test('preserves the original tool choice in Responses results without tools', () => {
    const translation = translate({ input: 'Hello', tool_choice: 'none' })
    const result = createMessagesBackedResponsesResult({
      context: translation,
      id: 'resp_no_tools',
      output: [],
      outputText: '',
      status: 'completed',
    })

    expect(result.tool_choice).toBe('none')
  })

  test('keeps named tool choices for top-level tools', () => {
    const result = translate({
      input: 'Check the weather',
      tools: [{ type: 'function', name: 'getWeather', parameters: null }],
      tool_choice: { type: 'function', name: 'getWeather' },
    })

    expect(result.messagesPayload.tool_choice).toEqual({
      type: 'tool',
      name: 'getWeather',
    })
  })

  test('keeps required and disabled choices for input tools with empty top-level tools', () => {
    for (const toolChoice of ['required', 'none'] as const) {
      const result = translate({
        input: [
          {
            role: 'developer',
            type: 'additional_tools',
            tools: [{ type: 'custom', name: 'apply_patch' }],
          },
          { role: 'user', content: 'Update the file', type: 'message' },
        ],
        tools: [],
        tool_choice: toolChoice,
      })

      expect(result.messagesPayload.tools?.[0]?.name).toBe('apply_patch')
      expect(result.messagesPayload.tool_choice).toEqual({
        type: toolChoice === 'required' ? 'any' : 'none',
      })
    }
  })

  test('loads custom tools from input.additional_tools', () => {
    const result = translate({
      input: [
        {
          id: 'tools-1',
          role: 'developer',
          tools: [
            {
              type: 'custom',
              name: 'apply_patch',
              description: 'Apply a patch to workspace files',
              format: { type: 'text' },
            },
          ],
          type: 'additional_tools',
        },
        { role: 'user', content: 'Update the file', type: 'message' },
      ],
      tool_choice: { type: 'custom', name: 'apply_patch' },
    })

    expect(result.messagesPayload.tools).toEqual([
      {
        name: 'apply_patch',
        description: 'Apply a patch to workspace files',
        input_schema: {
          type: 'object',
          properties: { input: { type: 'string' } },
          required: ['input'],
          additionalProperties: false,
        },
        strict: true,
      },
    ])
    expect(result.messagesPayload.tool_choice).toEqual({
      type: 'tool',
      name: 'apply_patch',
    })
    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Update the file',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('does not synthesize tools from undeclared tool call history', () => {
    const result = translate({
      input: [
        {
          type: 'function_call',
          call_id: 'call_00_ET_DM1gjjhO7owedlK9BQF94440',
          name: 'functions__view_image',
          arguments: JSON.stringify({
            path: 'D:\\bud\\copilot-api\\docs\\screenshots\\desktop-dashboard.png',
          }),
          status: 'completed',
        },
      ],
    })

    expect(result.registry.tools).toEqual([])
    expect(result.messagesPayload.tools).toBeUndefined()
    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_00_ET_DM1gjjhO7owedlK9BQF94440',
            name: 'functions__view_image',
            input: {
              path: 'D:\\bud\\copilot-api\\docs\\screenshots\\desktop-dashboard.png',
            },
          },
        ],
      },
    ])
  })

  test('marks the last user message when the conversation ends with an assistant tool call', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'Show the dashboard', type: 'message' },
        {
          type: 'function_call',
          call_id: 'call_00_ET_DM1gjjhO7owedlK9BQF94440',
          name: 'functions__view_image',
          arguments: JSON.stringify({ path: 'dashboard.png' }),
          status: 'completed',
        },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Show the dashboard',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_00_ET_DM1gjjhO7owedlK9BQF94440',
            name: 'functions__view_image',
            input: { path: 'dashboard.png' },
          },
        ],
      },
    ])
  })

  test('merges input reasoning with the following assistant message', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'What is 2 + 2?', type: 'message' },
        {
          id: 'reasoning-1',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Calculate the sum.' }],
          encrypted_content: encodeReasoningSignature(
            'claude',
            'reasoning-signature',
          ),
        },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: '4' }],
          type: 'message',
        },
        { role: 'user', content: 'Thanks', type: 'message' },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: 'What is 2 + 2?' },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Calculate the sum.',
            signature: 'reasoning-signature',
          },
          { type: 'text', text: '4' },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Thanks',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('replays only reasoning the target model family can verify', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'Earlier', type: 'message' },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Untagged earlier.' }],
          encrypted_content: 'legacy-signature',
        },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done' }],
          type: 'message',
        },
        { role: 'user', content: 'Now', type: 'message' },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Gemini, unsigned.' }],
          encrypted_content: '',
        },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'From GPT.' }],
          encrypted_content: encodeReasoningSignature('gpt', 'gpt-signature'),
        },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'From Claude.' }],
          encrypted_content: encodeReasoningSignature('claude', 'CAQS'),
        },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Answer' }],
          type: 'message',
        },
      ],
    })

    const thinking = result.messagesPayload.messages.flatMap((message) =>
      Array.isArray(message.content) ?
        message.content.filter((block) => block.type === 'thinking')
      : [],
    )
    expect(thinking).toEqual([
      { type: 'thinking', thinking: 'From Claude.', signature: 'CAQS' },
    ])
  })

  test('preserves unsigned reasoning for chat-based models', () => {
    const result = translateResponsesToMessages(
      {
        model: 'gemini-4-carbon',
        input: [
          { type: 'message', role: 'user', content: 'Continue' },
          {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Previous thought.' }],
            encrypted_content: '',
          },
          { type: 'message', role: 'assistant', content: 'Result' },
        ],
      },
      { model: 'gemini-4-carbon' },
    )
    expect(result.messagesPayload.messages[1]?.content).toMatchObject([
      { type: 'thinking', thinking: 'Previous thought.', signature: '' },
      { type: 'text', text: 'Result' },
    ])
  })

  test('pairs tool calls and outputs that lost their call IDs', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'Run it', type: 'message' },
        { type: 'function_call', name: 'shell', arguments: '{}' },
        { type: 'function_call_output', output: 'first' },
        { type: 'function_call_output', call_id: '', output: 'orphan' },
      ] as Array<ResponseInputItem>,
    })

    const [, assistant, user] = result.messagesPayload.messages
    const call = (
      assistant?.content as unknown as Array<Record<string, unknown>>
    )[0]
    expect(call).toMatchObject({ type: 'tool_use', id: 'call_missing_0' })
    expect(user?.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'call_missing_0', content: 'first' },
      { type: 'text', text: 'Output of an earlier tool call:' },
      { type: 'text', text: 'orphan' },
    ])
  })

  test('recovers missing IDs on either side of an unambiguous tool call', () => {
    for (const [callId, outputId, expected] of [
      ['call_existing', '', 'call_existing'],
      ['', 'call_returned', 'call_returned'],
      ['', '', 'call_missing_0'],
    ]) {
      const result = translate({
        input: [
          { type: 'message', role: 'user', content: 'Run it' },
          {
            type: 'function_call',
            call_id: callId,
            name: 'shell',
            arguments: '{}',
          },
          { type: 'function_call_output', call_id: outputId, output: 'done' },
        ],
      })
      const [, assistant, user] = result.messagesPayload.messages
      expect(assistant?.content).toMatchObject([
        { type: 'tool_use', id: expected },
      ])
      expect(user?.content).toMatchObject([
        { type: 'tool_result', tool_use_id: expected, content: 'done' },
      ])
    }
  })

  test('uses known results to resolve parallel calls without guessing', () => {
    const calls = [
      {
        type: 'function_call',
        call_id: 'call_first',
        name: 'shell',
        arguments: '{}',
      },
      {
        type: 'function_call',
        call_id: 'call_second',
        name: 'shell',
        arguments: '{}',
      },
    ] as Array<ResponseInputItem>
    const result = translate({
      input: [
        { type: 'message', role: 'user', content: 'Run both' },
        ...calls,
        { type: 'function_call_output', call_id: '', output: 'second' },
        {
          type: 'function_call_output',
          call_id: 'call_first',
          output: 'first',
        },
      ],
    })
    expect(result.messagesPayload.messages.at(-1)?.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'call_second', content: 'second' },
      { type: 'tool_result', tool_use_id: 'call_first', content: 'first' },
    ])
    expect(() =>
      translate({
        input: [
          { type: 'message', role: 'user', content: 'Run both' },
          ...calls,
          { type: 'function_call_output', call_id: '', output: 'ambiguous' },
        ],
      }),
    ).toThrow('Cannot safely match a tool output without call_id')
  })

  test('does not reuse a synthetic ID belonging to another tool call', () => {
    const result = translate({
      input: [
        { type: 'message', role: 'user', content: 'Run both' },
        {
          type: 'function_call',
          call_id: 'call_missing_0',
          name: 'shell',
          arguments: '{}',
        },
        { type: 'custom_tool_call', call_id: '', name: 'patch', input: 'x' },
        {
          type: 'function_call_output',
          call_id: 'call_missing_0',
          output: 'first',
        },
        { type: 'custom_tool_call_output', call_id: '', output: 'second' },
      ],
    })
    expect(result.messagesPayload.messages[1]?.content).toMatchObject([
      { type: 'tool_use', id: 'call_missing_0' },
      { type: 'tool_use', id: 'call_missing_1' },
    ])
    expect(result.messagesPayload.messages.at(-1)?.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'call_missing_0' },
      { type: 'tool_result', tool_use_id: 'call_missing_1' },
    ])
  })

  test('rejects a malformed tool call ID instead of treating it as missing', () => {
    const input = JSON.parse(
      '[{"type":"function_call_output","call_id":42,"output":"result"}]',
    ) as Array<ResponseInputItem>
    expect(() => translate({ input })).toThrow(
      'function_call_output.call_id must be a string',
    )
  })

  test('replays GPT web searches with missing or non-Anthropic IDs', () => {
    const lookups: Array<[string | undefined, string]> = []
    const result = translateResponsesToMessages(
      {
        model: 'claude-sonnet-4.6',
        input: [
          { role: 'user', content: 'Search', type: 'message' },
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'first' },
          },
          {
            type: 'web_search_call',
            id: 'ws_a+b/c==',
            status: 'completed',
            action: { type: 'search', query: 'second' },
          },
          {
            type: 'web_search_call',
            id: 'ws_page',
            status: 'completed',
            action: { type: 'open_page', url: 'https://nodejs.org' },
          },
          { role: 'user', content: 'Next', type: 'message' },
        ],
      } as ResponsesPayload,
      {
        model: 'claude-sonnet-4.6',
        webSearchResult: (id, query) => {
          lookups.push([id, query])
          return `result ${query}`
        },
      },
    )

    const blocks = result.messagesPayload.messages.flatMap((message) =>
      Array.isArray(message.content) ?
        (message.content as unknown as Array<Record<string, unknown>>)
      : [],
    )
    const ids = blocks.flatMap((block) =>
      block.type === 'tool_use' ? [String(block.id)]
      : block.type === 'tool_result' ? [String(block.tool_use_id)]
      : [],
    )
    expect(ids).toHaveLength(6)
    expect(ids.every((id) => /^[a-zA-Z0-9_-]+$/u.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(lookups).toEqual([
      [undefined, 'first'],
      ['ws_a+b/c==', 'second'],
      ['ws_page', 'open https://nodejs.org'],
    ])
  })

  test('prepares history from other models for native Responses models', () => {
    const input = [
      { role: 'user', content: 'Earlier', type: 'message' },
      { type: 'reasoning', summary: [], encrypted_content: 'gpt-own' },
      { role: 'user', content: 'Now', type: 'message' },
      { type: 'reasoning', summary: [], encrypted_content: 'gpt-current' },
    ] as Array<ResponseInputItem>
    expect(prepareNativeResponsesInput(input)).toEqual({
      input,
      changed: false,
    })
    expect(
      prepareNativeResponsesInput(input, { dropEarlierReasoning: true }).input,
    ).toEqual([input[0], input[2], input[3]])
  })

  test('keeps an empty thinking text for reasoning items without a summary', () => {
    const result = translate({
      input: [
        { role: 'user', content: 'What is 2 + 2?', type: 'message' },
        {
          id: 'reasoning-1',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'reasoning-signature',
        },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'What is 2 + 2?',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: '',
            signature: 'reasoning-signature',
          },
        ],
      },
    ])
  })

  test('restores namespace on Responses function calls', () => {
    const translation = translate({
      input: [
        {
          role: 'developer',
          tools: [
            {
              type: 'namespace',
              name: 'workspace',
              tools: [
                {
                  type: 'function',
                  name: 'read_file',
                  description: 'Read a workspace file',
                  parameters: {
                    type: 'object',
                    properties: { path: { type: 'string' } },
                  },
                  strict: false,
                },
              ],
            },
          ],
          type: 'additional_tools',
        },
        { role: 'user', content: 'Read the file', type: 'message' },
      ],
    })
    expect(translation.messagesPayload.tools?.[0]?.name).toBe(
      'workspace__read_file',
    )

    const response: AnthropicResponse = {
      content: [
        {
          type: 'tool_use',
          id: 'call-read',
          name: 'workspace__read_file',
          input: { path: 'README.md' },
        },
      ],
      id: 'msg_namespace',
      model: 'claude-sonnet-4.6',
      role: 'assistant',
      stop_reason: 'tool_use',
      stop_sequence: null,
      type: 'message',
      usage: { input_tokens: 8, output_tokens: 3 },
    }

    const result = translateAnthropicToResponses(response, translation)
    expect(result.output[0]).toMatchObject({
      type: 'function_call',
      call_id: 'call-read',
      name: 'read_file',
      namespace: 'workspace',
      arguments: JSON.stringify({ path: 'README.md' }),
    })
  })

  test('drops empty text parts from custom tool call outputs', () => {
    const result = translate({
      input: [
        {
          type: 'custom_tool_call_output',
          call_id: 'call_50129f9955894d1790d490b0',
          output: [
            {
              type: 'input_text',
              text: 'Script completed\nWall time 1.3 seconds\nOutput:\n',
            },
            { type: 'input_text', text: '' },
          ],
        },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_50129f9955894d1790d490b0',
            content: [
              {
                type: 'text',
                text: 'Script completed\nWall time 1.3 seconds\nOutput:\n',
              },
            ],
            is_error: false,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('falls back to empty text when tool call output parts are all empty', () => {
    const result = translate({
      input: [
        {
          type: 'function_call_output',
          call_id: 'call-empty',
          output: [{ type: 'input_text', text: '' }],
        },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-empty',
            content: '',
            is_error: false,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('keeps input tools when a compaction request trims older input', () => {
    const result = translate({
      input: [
        {
          role: 'developer',
          tools: [
            {
              type: 'custom',
              name: 'apply_patch',
              description: 'Apply a patch',
            },
          ],
          type: 'additional_tools',
        },
        {
          id: 'cmp-1',
          type: 'compaction',
          encrypted_content: encodeMessagesCompaction('Existing handoff'),
        },
        { role: 'user', content: 'Continue', type: 'message' },
        { type: 'compaction_trigger' },
      ],
      tool_choice: 'auto',
    })

    expect(result.compaction).toBe(true)
    expect(result.messagesPayload.tools).toEqual([
      {
        name: 'apply_patch',
        description: 'Apply a patch',
        input_schema: {
          type: 'object',
          properties: { input: { type: 'string' } },
          required: ['input'],
          additionalProperties: false,
        },
        strict: true,
      },
    ])
    expect(result.messagesPayload.tool_choice).toEqual({ type: 'auto' })
  })

  test('uses the Codex local handoff prompt for compaction requests', () => {
    const expectedPrompt = [
      'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
      'Do NOT continue the task, make changes, or call any tools. Your only output must be the handoff summary.',
      '',
      'Include:',
      '- Current progress and key decisions made',
      '- Important context, constraints, or user preferences',
      '- What remains to be done (clear next steps)',
      '- Any critical data, examples, or references needed to continue',
      '',
      'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
      '',
      'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
    ].join('\n')

    const result = translate({
      input: [
        { role: 'user', content: 'Implement the feature', type: 'message' },
        { type: 'compaction_trigger' },
      ],
    })

    expect(result.messagesPayload.messages).toEqual([
      { role: 'user', content: 'Implement the feature' },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: expectedPrompt,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('rejects server-side tool_search and unsupported tools', () => {
    expect(() =>
      translate({
        input: 'hello',
        tools: [{ type: 'tool_search', execution: 'server' }],
      }),
    ).toThrow("does not support 'server' tool_search execution")

    expect(() =>
      translate({
        input: 'hello',
        tools: [{ type: 'apply_patch', name: 'apply_patch' }],
      }),
    ).toThrow("does not support tool 'apply_patch'")
  })

  test('supports client-side tool_search and defer_loading across Messages and Chat Completions', async () => {
    // Turn 1: deferred tools are omitted from the request; client tool_search is registered.
    const turn1 = translate({
      input: 'Find the GitHub PR list tool',
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          description: 'Run shell',
          parameters: {
            type: 'object',
            properties: { cmd: { type: 'string' } },
          },
        },
        {
          type: 'function',
          name: 'github_list_prs',
          description: 'List PRs',
          defer_loading: true,
          parameters: {
            type: 'object',
            properties: { repo: { type: 'string' } },
          },
        },
        {
          type: 'namespace',
          name: 'mcp__github',
          description: 'GitHub MCP',
          tools: [
            {
              type: 'function',
              name: 'get_issue',
              description: 'Get an issue',
              defer_loading: true,
              parameters: {
                type: 'object',
                properties: { number: { type: 'number' } },
              },
            },
          ],
        },
        {
          type: 'tool_search',
          execution: 'client',
          description: 'Search deferred tools',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              limit: { type: 'number' },
            },
            required: ['query'],
          },
        },
      ],
      tool_choice: { type: 'tool_search' },
    })

    const turn1Tools = turn1.messagesPayload.tools ?? []
    expect(turn1Tools.map((tool) => tool.name)).toEqual([
      'exec_command',
      'tool_search',
    ])
    expect(turn1.messagesPayload.tool_choice).toEqual({
      type: 'tool',
      name: 'tool_search',
    })

    // Non-streaming Anthropic tool_use -> Responses tool_search_call with parsed object arguments.
    const anthropicTurn1: AnthropicResponse = {
      id: 'msg_ts1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4.6',
      stop_reason: 'tool_use',
      stop_sequence: null,
      content: [
        {
          type: 'tool_use',
          id: 'call_ts1',
          name: 'tool_search',
          input: { query: 'github issue', limit: 5 },
        },
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    }
    const responsesTurn1 = translateAnthropicToResponses(anthropicTurn1, turn1)
    expect(responsesTurn1.output).toEqual([
      {
        id: expect.stringMatching(/^tsc_/) as unknown as string,
        type: 'tool_search_call',
        call_id: 'call_ts1',
        execution: 'client',
        status: 'completed',
        arguments: { query: 'github issue', limit: 5 },
      },
    ])

    // Chat Completions adapter also round-trips tool_search transparently via Messages.
    const openAiPayload = translateToOpenAI(turn1.messagesPayload)
    expect(openAiPayload.tools?.map((t) => t.function.name)).toEqual([
      'exec_command',
      'tool_search',
    ])
    expect(openAiPayload.tool_choice).toEqual({
      type: 'function',
      function: { name: 'tool_search' },
    })
    const backToAnthropic = translateToAnthropic({
      id: 'chatcmpl_ts1',
      object: 'chat.completion',
      created: 1,
      model: 'gemini-4-neon',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_ts1',
                type: 'function',
                function: {
                  name: 'tool_search',
                  arguments: '{"query":"github issue","limit":5}',
                },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })
    const chatResponses = translateAnthropicToResponses(backToAnthropic, turn1)
    expect(chatResponses.output).toEqual([
      {
        id: expect.stringMatching(/^tsc_/) as unknown as string,
        type: 'tool_search_call',
        call_id: 'call_ts1',
        execution: 'client',
        status: 'completed',
        arguments: { query: 'github issue', limit: 5 },
      },
    ])

    // Streaming SSE: emits added (in_progress) + done (completed with object args),
    // with NO function_call_arguments deltas.
    async function* anthropicEvents() {
      yield {
        event: 'message_start',
        data: JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_ts_stream',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4.6',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 50, output_tokens: 0 },
          },
        }),
      }
      yield {
        event: 'content_block_start',
        data: JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'call_ts_stream',
            name: 'tool_search',
            input: {},
          },
        }),
      }
      yield {
        event: 'content_block_delta',
        data: JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: '{"query":"github',
          },
        }),
      }
      yield {
        event: 'content_block_delta',
        data: JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: ' issue"}',
          },
        }),
      }
      yield {
        event: 'content_block_stop',
        data: JSON.stringify({ type: 'content_block_stop', index: 0 }),
      }
      yield {
        event: 'message_delta',
        data: JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 15 },
        }),
      }
      yield {
        event: 'message_stop',
        data: JSON.stringify({ type: 'message_stop' }),
      }
    }
    const streamEvents: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(
      anthropicEvents(),
      turn1,
    )) {
      streamEvents.push(event)
    }
    expect(
      streamEvents.some((e) =>
        e.type.startsWith('response.function_call_arguments'),
      ),
    ).toBe(false)
    const added = streamEvents.find(
      (e) => e.type === 'response.output_item.added',
    )
    const done = streamEvents.find(
      (e) => e.type === 'response.output_item.done',
    )
    expect(added).toMatchObject({
      type: 'response.output_item.added',
      item: {
        id: expect.stringMatching(/^tsc_/) as unknown as string,
        type: 'tool_search_call',
        call_id: 'call_ts_stream',
        execution: 'client',
        status: 'in_progress',
        arguments: {},
      },
    })
    expect(done).toMatchObject({
      type: 'response.output_item.done',
      item: {
        id: (added as { item: { id: string } }).item.id,
        type: 'tool_search_call',
        call_id: 'call_ts_stream',
        execution: 'client',
        status: 'completed',
        arguments: { query: 'github issue' },
      },
    })

    // Turn 2: tool_search_output activates deferred flat + namespaced tools appended
    // after Turn-1 tools so the prompt-cache prefix stays stable.
    const turn2 = translate({
      input: [
        {
          role: 'user',
          content: 'Find the GitHub issue tool',
          type: 'message',
        },
        {
          id: 'tsc_call_ts1',
          type: 'tool_search_call',
          call_id: 'call_ts1',
          execution: 'client',
          status: 'completed',
          arguments: { query: 'github issue' },
        },
        {
          type: 'tool_search_output',
          call_id: 'call_ts1',
          execution: 'client',
          status: 'completed',
          tools: [
            {
              type: 'function',
              name: 'github_list_prs',
              description: 'List PRs',
              defer_loading: true,
              parameters: {
                type: 'object',
                properties: { repo: { type: 'string' } },
              },
            },
            {
              type: 'namespace',
              name: 'mcp__github',
              description: 'GitHub MCP',
              tools: [
                {
                  type: 'function',
                  name: 'get_issue',
                  description: 'Get an issue',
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
      ],
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          description: 'Run shell',
          parameters: {
            type: 'object',
            properties: { cmd: { type: 'string' } },
          },
        },
        {
          type: 'function',
          name: 'github_list_prs',
          description: 'List PRs',
          defer_loading: true,
          parameters: {
            type: 'object',
            properties: { repo: { type: 'string' } },
          },
        },
        { type: 'tool_search', execution: 'client' },
      ],
    })

    const turn2ToolNames = (turn2.messagesPayload.tools ?? []).map(
      (t) => t.name,
    )
    expect(turn2ToolNames.slice(0, 2)).toEqual(['exec_command', 'tool_search'])
    expect(turn2ToolNames).toContain('github_list_prs')
    const nsDescriptor = Array.from(turn2.registry.byAlias.values()).find(
      (d) => d.name === 'get_issue' && d.namespace === 'mcp__github',
    )
    expect(nsDescriptor).toBeDefined()
    expect(turn2ToolNames).toContain(nsDescriptor!.alias)

    // Replayed assistant tool_use + user tool_result for the search call.
    expect(turn2.messagesPayload.messages[1]).toMatchObject({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'call_ts1',
          name: 'tool_search',
          input: { query: 'github issue' },
        },
      ],
    })
    expect(turn2.messagesPayload.messages[2]).toMatchObject({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_ts1',
        },
      ],
    })

    // Calling the activated namespaced tool restores original name + namespace.
    const turn2Result = translateAnthropicToResponses(
      {
        id: 'msg_ts2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4.6',
        stop_reason: 'tool_use',
        stop_sequence: null,
        content: [
          {
            type: 'tool_use',
            id: 'call_issue_1',
            name: nsDescriptor!.alias,
            input: { number: 42 },
          },
        ],
        usage: { input_tokens: 120, output_tokens: 25 },
      },
      turn2,
    )
    expect(turn2Result.output).toEqual([
      {
        id: expect.stringMatching(/^fc_/) as unknown as string,
        type: 'function_call',
        call_id: 'call_issue_1',
        name: 'get_issue',
        namespace: 'mcp__github',
        arguments: '{"number":42}',
        status: 'completed',
      },
    ])
  })

  test('maps only valid Anthropic effort levels', () => {
    expect(
      translate({ input: 'hello', reasoning: { effort: 'minimal' } })
        .messagesPayload.output_config,
    ).toEqual({ effort: 'low' })
    expect(
      translate({ input: 'hello', reasoning: { effort: 'none' } })
        .messagesPayload.output_config,
    ).toBeUndefined()
    expect(
      translate({ input: 'hello', reasoning: { effort: 'max' } })
        .messagesPayload.output_config,
    ).toEqual({ effort: 'max' })
  })

  test('appends a JSON schema instruction as the trailing user message', () => {
    const translation = translate({
      input: [{ role: 'user', content: 'Give me a title', type: 'message' }],
      text: {
        format: {
          type: 'json_schema',
          name: 'codex_output_schema',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 36 },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
      },
    })

    const text = trailingUserMessageText(translation)
    expect(text).toContain('"codex_output_schema"')
    expect(text).toContain('"minLength": 1')
    expect(text).toContain('Do not wrap the JSON')
    expect(text).not.toContain('Do not call any tools')
  })

  test('preserves tool_choice for schema output with registered tools', () => {
    for (const toolChoice of ['auto', 'required'] as const) {
      const translation = translate({
        input: [{ role: 'user', content: 'Give me a title', type: 'message' }],
        tools: [{ type: 'function', name: 'getWeather', parameters: null }],
        tool_choice: toolChoice,
        text: {
          format: {
            type: 'json_schema',
            name: 'codex_output_schema',
            strict: true,
            schema: {
              type: 'object',
              properties: { title: { type: 'string' } },
              required: ['title'],
              additionalProperties: false,
            },
          },
        },
      })

      expect(translation.messagesPayload.tools).toHaveLength(1)
      expect(translation.messagesPayload.tool_choice).toEqual({
        type: toolChoice === 'required' ? 'any' : toolChoice,
      })
      const text = trailingUserMessageText(translation)
      expect(text).toContain('"codex_output_schema"')
      expect(text).not.toContain('Do not call any tools')
    }
  })

  test('appends a JSON object instruction for json_object formats', () => {
    const translation = translate({
      input: 'Give me a title',
      text: { format: { type: 'json_object' } },
    })

    const text = trailingUserMessageText(translation)
    expect(text).toContain('Respond with a single JSON object.')
    expect(text).not.toContain('Do not call any tools')
    expect(text).not.toContain('JSON schema:')
  })

  test('keeps tool call tips when a text format is specified', () => {
    for (const format of [
      {
        type: 'json_schema',
        name: 'codex_output_schema',
        schema: { type: 'object' },
      },
      { type: 'json_object' },
      { type: 'text' },
    ] as const) {
      const withFormat = translateWithTips({
        input: 'Give me a title',
        tools: [{ type: 'function', name: 'getWeather', parameters: null }],
        text: { format },
      })

      expect(JSON.stringify(withFormat.messagesPayload.system ?? '')).toContain(
        '# Tool Call Tips',
      )
    }

    const withoutFormat = translateWithTips({ input: 'Give me a title' })
    expect(
      JSON.stringify(withoutFormat.messagesPayload.system ?? ''),
    ).toContain('# Tool Call Tips')
  })

  test('builds instructions for JSON formats and ignores text formats', () => {
    expect(
      buildOutputFormatInstruction({
        type: 'json_schema',
        name: 'codex_output_schema',
        schema: { type: 'object' },
      }),
    ).toContain('"codex_output_schema"')
    expect(
      buildOutputFormatInstruction({
        type: 'json_object',
      }),
    ).toContain('Respond with a single JSON object.')
    expect(buildOutputFormatInstruction({ type: 'text' })).toBeNull()
    expect(buildOutputFormatInstruction(null)).toBeNull()
    expect(buildOutputFormatInstruction(undefined)).toBeNull()
  })

  test('keeps tools available for text formats without instructions', () => {
    const plainText = translate({
      input: 'hello',
      tools: [{ type: 'function', name: 'getWeather', parameters: null }],
      tool_choice: 'auto',
      text: { format: { type: 'text' } },
    })
    expect(plainText.messagesPayload.tools).toHaveLength(1)
    expect(plainText.messagesPayload.tool_choice).toEqual({ type: 'auto' })
    expect(trailingUserMessageText(plainText)).toBe('hello')

    const emptyFormat = translate({
      input: 'hello',
      text: { format: null },
    })
    expect(emptyFormat.messagesPayload.messages).toHaveLength(1)
    expect(emptyFormat.messagesPayload.tool_choice).toBeUndefined()

    const noTextConfig = translate({ input: 'hello' })
    expect(noTextConfig.messagesPayload.messages).toHaveLength(1)
  })

  test('marks reasoning translated from a Messages response', () => {
    const translation = translate({ input: 'Explain the result' })
    const result = translateAnthropicToResponses(
      {
        content: [
          {
            type: 'thinking',
            thinking: 'Check the result.',
            signature: 'claude-signature',
          },
        ],
        id: 'msg_reasoning',
        model: 'claude-sonnet-4.6',
        role: 'assistant',
        stop_reason: 'end_turn',
        stop_sequence: null,
        type: 'message',
        usage: { input_tokens: 8, output_tokens: 3 },
      },
      translation,
    )

    expect(result.output[0]?.type).toBe('reasoning')
    expect(
      decodeReasoningSignature(
        (result.output[0] as { encrypted_content?: string }).encrypted_content,
      ),
    ).toEqual({ family: 'claude', signature: 'claude-signature' })
    expect(result.output[0]?.id?.endsWith('__a1')).toBe(true)
  })

  test('translates an apply_patch tool use back to a custom tool call', () => {
    const translation = translate({
      input: [
        {
          role: 'developer',
          tools: [{ type: 'custom', name: 'apply_patch' }],
          type: 'additional_tools',
        },
        { role: 'user', content: 'Patch it', type: 'message' },
      ],
    })
    const response: AnthropicResponse = {
      content: [
        {
          type: 'tool_use',
          id: 'call-1',
          name: 'apply_patch',
          input: { input: '*** Begin Patch' },
        },
      ],
      id: 'msg_1',
      model: 'claude-sonnet-4.6',
      role: 'assistant',
      stop_reason: 'tool_use',
      stop_sequence: null,
      type: 'message',
      usage: { input_tokens: 10, output_tokens: 4 },
    }

    const result = translateAnthropicToResponses(response, translation)
    expect(result.output[0]?.id).toMatch(/^ctc_/)
    expect(result.output).toMatchObject([
      {
        type: 'custom_tool_call',
        call_id: 'call-1',
        name: 'apply_patch',
        input: '*** Begin Patch',
      },
    ])
  })

  test('streams apply_patch as Responses custom tool events', async () => {
    const translation = translate({
      input: [
        {
          role: 'developer',
          tools: [{ type: 'custom', name: 'apply_patch' }],
          type: 'additional_tools',
        },
        { role: 'user', content: 'Patch it', type: 'message' },
      ],
      stream: true,
    })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_stream',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-stream',
          name: 'apply_patch',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"input": "*** Begin',
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: ' Patch"',
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '}' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    const toolDeltas = events.flatMap((event) =>
      event.type === 'response.custom_tool_call_input.delta' ?
        [event.delta]
      : [],
    )
    expect(toolDeltas).toEqual(['*** Begin', ' Patch'])
    const toolDone = events.find(
      (event) => event.type === 'response.custom_tool_call_input.done',
    )
    expect(toolDone?.type).toBe('response.custom_tool_call_input.done')
    if (toolDone?.type === 'response.custom_tool_call_input.done') {
      expect(typeof toolDone.item_id).toBe('string')
      expect(toolDone.name).toBe('apply_patch')
      expect(toolDone.input).toBe('*** Begin Patch')
    }
    const outputDone = events.find(
      (event) =>
        event.type === 'response.output_item.done'
        && event.item.type === 'custom_tool_call',
    )
    expect(outputDone?.type).toBe('response.output_item.done')
    if (
      outputDone?.type === 'response.output_item.done'
      && outputDone.item.type === 'custom_tool_call'
    ) {
      expect(outputDone.item.id).toMatch(/^ctc_/)
      expect(outputDone.item).toMatchObject({
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: '*** Begin Patch',
        status: 'completed',
      })
    }
    const completed = events.at(-1)
    expect(completed?.type).toBe('response.completed')
    if (completed?.type === 'response.completed') {
      expect(completed.response.output).toEqual([])
    }
  })

  test('uses an empty encrypted content fallback for unsigned stream reasoning', async () => {
    const translation = translate({
      input: 'Explain the result',
      stream: true,
    })
    const signature = Buffer.from('real-signature', 'utf8').toString('base64')
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_reasoning_stream',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: 'Unsigned reasoning' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: '' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'thinking', thinking: 'Signed reasoning' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'signature_delta', signature },
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_stop' },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }
    const reasoningItems = events.flatMap((event) => {
      if (
        event.type !== 'response.output_item.added'
        && event.type !== 'response.output_item.done'
      ) {
        return []
      }
      return event.item.type === 'reasoning' ? [event.item] : []
    })

    expect(reasoningItems).toHaveLength(4)
    expect(new Set(reasoningItems.map((item) => item.id)).size).toBe(2)
    expect(reasoningItems.every((item) => item.id.endsWith('__a1'))).toBe(true)
    expect(reasoningItems[0]?.encrypted_content).toBe('')
    expect(reasoningItems[1]?.encrypted_content).toBe('')
    expect(reasoningItems[2]?.encrypted_content).toBe('')
    expect(
      decodeReasoningSignature(reasoningItems[3]?.encrypted_content),
    ).toEqual({ family: 'claude', signature })
    expectCanonicalBase64(reasoningItems[3]?.encrypted_content)
  })

  test('uses Base64 encrypted content for stream compaction', async () => {
    const translation = translate({
      input: [
        { role: 'user', content: 'Implement the feature', type: 'message' },
        { type: 'compaction_trigger' },
      ],
      stream: true,
    })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_compaction_stream',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'Current progress' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: ' and next steps' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }
    const compaction = events.find(
      (event) =>
        event.type === 'response.output_item.done'
        && event.item.type === 'compaction',
    )

    expect(compaction?.type).toBe('response.output_item.done')
    if (
      compaction?.type === 'response.output_item.done'
      && compaction.item.type === 'compaction'
    ) {
      expectCanonicalBase64(compaction.item.encrypted_content)
      expect(decodeMessagesCompaction(compaction.item.encrypted_content)).toBe(
        'Current progress and next steps',
      )
    }
  })

  test('streams initial custom tool input without terminal output', async () => {
    const translation = translate({
      input: 'Patch it',
      tools: [{ type: 'custom', name: 'apply_patch' }],
      stream: true,
    })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_initial_input',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-initial',
          name: 'apply_patch',
          input: { input: 'from start' },
        },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    const delta = events.find(
      (event) => event.type === 'response.custom_tool_call_input.delta',
    )
    expect(delta).toMatchObject({ delta: 'from start' })
    const completed = events.at(-1)
    expect(completed?.type).toBe('response.completed')
    if (completed?.type === 'response.completed') {
      expect(completed.response.output).toEqual([])
    }
  })

  test('keeps function tool arguments incremental after state cleanup', async () => {
    const translation = translate({
      input: 'Read files',
      tools: [
        {
          type: 'function',
          name: 'read_file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
          },
          strict: false,
        },
      ],
      stream: true,
    })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_function_stream',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-first',
          name: 'read_file',
          input: { path: 'first' },
        },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'tool_use',
          id: 'call-second',
          name: 'read_file',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"path":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"second"}' },
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_stop' },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    const deltas = events.flatMap((event) =>
      event.type === 'response.function_call_arguments.delta' ?
        [event.delta]
      : [],
    )
    expect(deltas).toEqual(['{"path":"first"}', '{"path":', '"second"}'])
    const doneEvents = events.filter(
      (event) => event.type === 'response.function_call_arguments.done',
    )
    expect(doneEvents).toHaveLength(2)
    expect(
      events
        .filter((event) => event.type === 'response.output_item.added')
        .map((event) =>
          event.type === 'response.output_item.added' ? event.output_index : -1,
        ),
    ).toEqual([0, 1])
  })

  test('fails malformed custom input without terminal output items', async () => {
    const translation = translate({
      input: 'Patch it',
      tools: [{ type: 'custom', name: 'apply_patch' }],
      stream: true,
    })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_invalid_custom',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-invalid',
          name: 'apply_patch',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"wrong":' },
      },
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    expect(events.some((event) => event.type === 'error')).toBe(true)
    expect(
      events.some(
        (event) => event.type === 'response.custom_tool_call_input.done',
      ),
    ).toBe(false)
    const failed = events.at(-1)
    expect(failed?.type).toBe('response.failed')
    if (failed?.type === 'response.failed') {
      expect(failed.response.output).toEqual([])
    }
  })

  test('omits output from synthesized terminal stream events', () => {
    const translation = translate({ input: 'hello', stream: true })
    const result = translateAnthropicToResponses(
      {
        content: [{ type: 'text', text: 'hello' }],
        id: 'msg_synthesized',
        model: 'claude-sonnet-4.6',
        role: 'assistant',
        stop_reason: 'end_turn',
        stop_sequence: null,
        type: 'message',
        usage: { input_tokens: 2, output_tokens: 1 },
      },
      translation,
    )

    const events = responsesResultToStreamEvents(result)
    expect(
      events.some((event) => event.type === 'response.output_item.done'),
    ).toBe(true)
    const completed = events.at(-1)
    expect(completed?.type).toBe('response.completed')
    if (completed?.type === 'response.completed') {
      expect(completed.response.output).toEqual([])
    }
  })

  test('fails the response when the stream breaks during thinking output', async () => {
    const translation = translate({ input: 'hello', stream: true })
    const source = [
      {
        type: 'message_start',
        message: {
          content: [],
          id: 'msg_thinking_cut',
          model: 'claude-sonnet-4.6',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 2, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'partial thought' },
      },
      // The stream is interrupted here: no content_block_stop, no
      // message_delta and no message_stop ever arrive.
    ]
    async function* chunks() {
      await Promise.resolve()
      for (const event of source) yield { data: JSON.stringify(event) }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    expect(events.some((event) => event.type === 'response.completed')).toBe(
      false,
    )
    const error = events.find((event) => event.type === 'error')
    expect(error?.type).toBe('error')
    if (error?.type === 'error') {
      expect(error.message).toBe(
        'Messages stream ended without a message_stop event',
      )
    }
    const failed = events.at(-1)
    expect(failed?.type).toBe('response.failed')
    if (failed?.type === 'response.failed') {
      expect(failed.response.status).toBe('failed')
    }
  })

  test('emits failure events when the stream ends before initialization', async () => {
    const translation = translate({ input: 'hello', stream: true })
    async function* chunks() {
      await Promise.resolve()
      yield { data: '[DONE]' }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    expect(events.map((event) => event.type)).toEqual([
      'response.created',
      'response.in_progress',
      'error',
      'response.failed',
    ])
    expect(events.map((event) => event.sequence_number)).toEqual([0, 1, 2, 3])
    const error = events[2]
    if (error?.type === 'error') {
      expect(error.message).toBe('Messages API returned an empty stream')
    }
    const failed = events[3]
    if (failed?.type === 'response.failed') {
      expect(failed.response.status).toBe('failed')
    }
  })

  test('emits failure events when upstream errors before initialization', async () => {
    const translation = translate({ input: 'hello', stream: true })
    async function* chunks() {
      await Promise.resolve()
      yield {
        data: JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        }),
      }
    }

    const events: Array<ResponseStreamEvent> = []
    for await (const event of translateMessagesStream(chunks(), translation)) {
      events.push(event)
    }

    expect(events.map((event) => event.type)).toEqual([
      'response.created',
      'response.in_progress',
      'error',
      'response.failed',
    ])
    const error = events[2]
    if (error?.type === 'error') {
      expect(error.message).toBe('Overloaded')
    }
    const failed = events[3]
    if (failed?.type === 'response.failed') {
      expect(failed.response.status).toBe('failed')
    }
  })
})
