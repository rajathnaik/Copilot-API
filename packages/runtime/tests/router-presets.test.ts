import { describe, expect, test } from 'bun:test'
import type { AvailableModel, Credentials } from '../src/contracts'
import { createGateway } from '../src/routing/gateway'
import type { UsageEntry } from '../src/usage/usage-ledger'
import {
  Router,
  classifyRequest,
  describeRouters,
  familyModel,
  parseRouterModel,
  routerModels,
  userTurns,
  withRouteEffort,
} from '../src/routing/router-presets'
import { SourceService, type SourceFetch } from '../src/sources/source-service'

const efforts: AvailableModel['reasoningEfforts'] = ['low', 'medium', 'high']

function model(
  id: string,
  extra: Partial<AvailableModel> = {},
): AvailableModel {
  return {
    id: `pool/${id}`,
    name: id,
    sourceId: 'pool',
    sourceLabel: 'Host Pool',
    protocol: 'responses',
    protocols: ['responses', 'messages', 'chat-completions'],
    supportsTools: true,
    inputModalities: ['text', 'image'],
    contextWindow: 400_000,
    reasoningEfforts: efforts,
    premiumMultiplier: 1,
    ...extra,
  }
}

const catalog = [
  model('claude-opus-4.5', { premiumMultiplier: 15 }),
  model('claude-opus-4.6', { premiumMultiplier: 15 }),
  model('gpt-6.1-sol'),
  model('gpt-6.1-terra', { premiumMultiplier: 0.5 }),
  model('mai-code-2', { premiumMultiplier: 0.33 }),
  model('claude-haiku-4.5', {
    premiumMultiplier: 0.33,
    inputModalities: ['text'],
  }),
  model('gemini-3.8-flash', { premiumMultiplier: 0.25 }),
  model('gpt-5-mini', { premiumMultiplier: 0, reasoningEfforts: undefined }),
]

const ask = (text: string, history: string[] = []) => ({
  input: [...history, text].map((content) => ({ role: 'user', content })),
})

function route(
  router: Router,
  modelId: string,
  body: unknown,
  extra: { sessionId?: string; override?: string; dryRun?: boolean } = {},
) {
  return router.route(
    {
      model: modelId,
      protocol: 'responses',
      body,
      sessionId: extra.sessionId,
      override: extra.override,
    },
    extra.dryRun,
  )
}

describe('router request classification', () => {
  test('separates hard, investigation, clear changes and chores', () => {
    expect(classifyRequest('why is the login test flaky?')).toBe('hard')
    expect(classifyRequest('find the cause and fix it')).toBe('hard')
    expect(classifyRequest('where is the gateway port configured')).toBe(
      'investigate',
    )
    expect(
      classifyRequest('update `src/a.ts` to add a retry, then run the tests'),
    ).toBe('clear-change')
    expect(classifyRequest('commit this')).toBe('chore')
    expect(classifyRequest('brainstorm a better onboarding flow')).toBeNull()
    expect(classifyRequest('  ')).toBeNull()
  })

  test('reads user turns across protocols and skips injected context', () => {
    const responses = userTurns('responses', {
      input: [
        {
          role: 'user',
          content: '<environment_context>cwd</environment_context>',
        },
        { role: 'user', content: [{ type: 'input_text', text: 'first' }] },
        { type: 'function_call_output', output: 'x' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'second' },
            { type: 'input_image', image_url: 'data:' },
          ],
        },
      ],
    })
    expect(responses).toEqual({
      first: 'first',
      latest: 'second',
      latestImages: 1,
      count: 2,
    })
    expect(userTurns('responses', { input: 'hello' }).latest).toBe('hello')
    const messages = userTurns('messages', {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>x</system-reminder>' },
            { type: 'text', text: 'build it' },
          ],
        },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'tool_result', content: 'done' }] },
      ],
    })
    expect(messages).toMatchObject({ latest: 'build it', count: 1 })
    expect(
      userTurns('chat-completions', {
        messages: [{ role: 'user', content: 'hi' }],
      }).count,
    ).toBe(1)
    expect(userTurns('chat-completions', null).count).toBe(0)
  })

  test('parses presets and manual override suffixes', () => {
    expect(parseRouterModel('router/frontier-lite')).toEqual({
      preset: 'frontier-lite',
    })
    expect(parseRouterModel('router/budget-max:plan')).toEqual({
      preset: 'budget-max',
      override: 'plan',
    })
    expect(parseRouterModel('router/unknown')).toBeNull()
    expect(parseRouterModel('pool/gpt-6.1-sol')).toBeNull()
  })
})

describe('router presets', () => {
  test('Frontier Lite picks the newest model of each route family', () => {
    const router = new Router(() => catalog)
    const hard = route(
      router,
      'router/frontier-lite',
      ask('why does this crash?'),
    )
    expect(hard).toMatchObject({
      route: 'deep',
      modelId: 'pool/claude-opus-4.6',
      effort: 'high',
      reason: 'first-turn',
    })
    expect(
      route(
        router,
        'router/frontier-lite',
        ask('brainstorm an onboarding flow'),
      ),
    ).toMatchObject({
      route: 'daily',
      modelId: 'pool/gpt-6.1-sol',
      effort: 'medium',
    })
    expect(
      route(router, 'router/frontier-lite', ask('list the failing SQL jobs')),
    ).toMatchObject({ route: 'investigate', modelId: 'pool/gpt-6.1-terra' })
    expect(
      route(router, 'router/frontier-lite', ask('fix the typo')),
    ).toMatchObject({
      route: 'quick',
      modelId: 'pool/claude-haiku-4.5',
      effort: 'low',
    })
  })

  test('Budget Max picks the cheapest family by premium multiplier', () => {
    const router = new Router(() => catalog)
    expect(
      route(router, 'router/budget-max', ask('look into the gateway logs')),
    ).toMatchObject({ route: 'gather', modelId: 'pool/gpt-5-mini' })
    const executor = route(router, 'router/budget-max', ask('commit this'))
    expect(executor).toMatchObject({
      route: 'execute',
      modelId: 'pool/gpt-5-mini',
    })
    expect(executor?.effort).toBeUndefined()
    expect(
      route(router, 'router/budget-max', ask('design the sync architecture')),
    ).toMatchObject({
      route: 'plan',
      modelId: 'pool/gpt-6.1-sol',
      effort: 'high',
    })
  })

  test('keeps follow-ups and short hand-offs on the incumbent route', () => {
    const router = new Router(() => catalog)
    const first = 'list the failing SQL jobs'
    expect(route(router, 'router/frontier-lite', ask(first))?.route).toBe(
      'investigate',
    )
    // A tool loop repeats the same user turn.
    expect(route(router, 'router/frontier-lite', ask(first))?.reason).toBe(
      'same-turn',
    )
    expect(
      route(router, 'router/frontier-lite', ask('fix it', [first])),
    ).toMatchObject({ route: 'investigate', reason: 'follow-up' })
    expect(
      route(
        router,
        'router/frontier-lite',
        ask('commit this', [first, 'fix it']),
      ),
    ).toMatchObject({ route: 'investigate', reason: 'follow-up' })
    expect(
      route(
        router,
        'router/frontier-lite',
        ask('it still fails with the same error', [
          first,
          'fix it',
          'commit this',
        ]),
      ),
    ).toMatchObject({ route: 'deep', reason: 'escalated' })
  })

  test('sticky mode, session keys and manual overrides', () => {
    const router = new Router(() => catalog)
    route(router, 'router/budget-max:sticky', ask('commit this'), {
      sessionId: 's1',
    })
    expect(
      route(
        router,
        'router/budget-max:sticky',
        { input: 'now why does it crash?' },
        { sessionId: 's1' },
      ),
    ).toMatchObject({ route: 'execute', reason: 'sticky' })
    expect(
      route(router, 'router/budget-max:plan', ask('commit this')),
    ).toMatchObject({ route: 'plan', reason: 'override' })
    expect(
      route(router, 'router/frontier-lite', ask('commit this'), {
        override: 'deep',
      }),
    ).toMatchObject({ route: 'deep', reason: 'override' })
  })

  test('dry runs do not remember the conversation', () => {
    const router = new Router(() => catalog)
    route(router, 'router/frontier-lite', ask('commit this'), { dryRun: true })
    expect(
      route(
        router,
        'router/frontier-lite',
        ask('why does it crash', ['commit this']),
      ),
    ).toMatchObject({ route: 'deep', reason: 'first-turn' })
  })

  test('forgets conversations after the cache lifetime', () => {
    let clock = 0
    const router = new Router(
      () => catalog,
      () => clock,
    )
    route(router, 'router/frontier-lite', ask('commit this'))
    clock += 13 * 60 * 60 * 1000
    expect(
      route(router, 'router/frontier-lite', ask('fix it', ['commit this'])),
    ).toMatchObject({ reason: 'first-turn' })
  })

  test('falls back and reports unavailable or unfit routes', () => {
    const router = new Router(() => [model('gpt-6.1-sol')])
    expect(
      route(router, 'router/frontier-lite', ask('fix the typo')),
    ).toMatchObject({
      route: 'daily',
      modelId: 'pool/gpt-6.1-sol',
      unavailable: ['quick'],
    })
    const vision = new Router(() => catalog)
    expect(
      route(vision, 'router/frontier-lite', {
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'fix the typo' },
              { type: 'input_image', image_url: 'data:' },
            ],
          },
        ],
      }),
    ).toMatchObject({ route: 'quick', modelId: 'pool/gemini-3.8-flash' })
    expect(
      new Router(() => []).route({
        model: 'router/frontier-lite',
        protocol: 'responses',
        body: ask('hi'),
      }),
    ).toBeNull()
    expect(
      new Router(() => catalog).route({
        model: 'pool/gpt-6.1-sol',
        protocol: 'responses',
        body: {},
      }),
    ).toBeNull()
  })

  test('writes effort into each protocol and lists virtual models', () => {
    expect(
      withRouteEffort('responses', { reasoning: { summary: 'auto' } }, 'high'),
    ).toEqual({
      reasoning: { summary: 'auto', effort: 'high' },
    })
    expect(withRouteEffort('chat-completions', {}, 'low')).toEqual({
      reasoning_effort: 'low',
    })
    expect(withRouteEffort('messages', {}, 'medium')).toEqual({
      output_config: { effort: 'medium' },
    })
    expect(withRouteEffort('messages', { a: 1 }, undefined)).toEqual({ a: 1 })

    const listed = routerModels(catalog)
    expect(listed.map((item) => item.id)).toEqual([
      'router/frontier-lite',
      'router/budget-max',
    ])
    expect(listed[0]).toMatchObject({
      contextWindow: 400_000,
      supportsTools: true,
      inputModalities: ['text', 'image'],
    })
    expect(listed[0].reasoningEfforts).toBeUndefined()
    expect(routerModels([])).toEqual([])
    expect(familyModel(catalog, 'unknown')).toBeUndefined()
    const described = describeRouters([model('gpt-6.1-sol')])
    expect(
      described[0].routes.find((item) => item.name === 'daily'),
    ).toMatchObject({
      model: 'pool/gpt-6.1-sol',
      effort: 'medium',
    })
    expect(
      described[0].routes.find((item) => item.name === 'quick')?.model,
    ).toBeNull()
  })
})

function memoryCredentials(): Credentials {
  const values = new Map<string, string>()
  return {
    get: (id) => values.get(id) ?? '',
    async set(id, value) {
      values.set(id, value)
    },
    async remove(id) {
      values.delete(id)
    },
  }
}

describe('router presets on the gateway', () => {
  test('lists, dry-runs and routes router models on the local gateway only', async () => {
    const sent: Array<Record<string, unknown>> = []
    const fetcher: SourceFetch = async (url, init) => {
      if (url.endsWith('/v1/models'))
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'gpt-6.1-sol',
              name: 'GPT Sol',
              modelbridge: {
                protocol: 'responses',
                protocols: ['responses'],
                supportsTools: true,
                reasoningEfforts: ['low', 'medium', 'high'],
              },
            },
          ],
        })
      sent.push(JSON.parse(init?.body as string) as Record<string, unknown>)
      return Response.json({ id: 'resp', output: [] })
    }
    const sources = new SourceService(
      [],
      memoryCredentials(),
      () => {},
      fetcher,
    )
    const host = await sources.add({
      label: 'Host',
      kind: 'remote',
      baseUrl: 'https://host.example.test',
      protocol: 'responses',
      apiKey: 'key',
      shared: false,
    })
    const recorded: UsageEntry[] = []
    const gateway = createGateway(sources, 'secret', false, {
      record: (entry) => recorded.push(entry),
    })
    const headers = {
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
    }

    const models = (await (
      await gateway.request('/v1/models', { headers })
    ).json()) as { data: Array<{ id: string }> }
    expect(models.data.map((item) => item.id)).toContain('router/frontier-lite')
    const codex = (await (
      await gateway.request('/v1/codex/models', { headers })
    ).json()) as { models: Array<{ slug: string }> }
    expect(codex.models.map((item) => item.slug)).toContain('router/budget-max')

    const presets = (await (
      await gateway.request('/v1/router/presets', { headers })
    ).json()) as { presets: Array<{ id: string }> }
    expect(presets.presets).toHaveLength(2)

    const dry = await gateway.request('/v1/router/dry-run', {
      method: 'POST',
      headers: { ...headers, 'x-modelbridge-route': 'deep' },
      body: JSON.stringify({
        request: { model: 'router/frontier-lite', input: 'hi' },
      }),
    })
    expect(await dry.json()).toMatchObject({
      route: 'deep',
      modelId: `${host.id}/gpt-6.1-sol`,
      reason: 'override',
    })
    expect(sent).toHaveLength(0)
    expect(
      (
        await gateway.request('/v1/router/dry-run', {
          method: 'POST',
          headers,
          body: JSON.stringify({ protocol: 'nope', request: {} }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await gateway.request('/v1/router/dry-run', {
          method: 'POST',
          headers,
          body: JSON.stringify({ request: { model: 'router/unknown' } }),
        })
      ).status,
    ).toBe(404)

    const response = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'router/frontier-lite', input: 'why?' }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('x-modelbridge-route')).toBe(
      'frontier-lite/deep; GPT Sol; high; first-turn',
    )
    expect(response.headers.get('x-modelbridge-source')).toBe('Host')
    await response.text()
    expect(recorded.at(-1)).toMatchObject({
      source: 'Host',
      route: 'frontier-lite/deep',
    })
    expect(sent[0]).toMatchObject({
      model: 'gpt-6.1-sol',
      reasoning: { effort: 'high' },
    })

    const shared = createGateway(sources, 'secret', true)
    expect(
      (await shared.request('/v1/router/presets', { headers })).status,
    ).toBe(404)
    expect(
      (
        await shared.request('/v1/router/dry-run', {
          method: 'POST',
          headers,
          body: '{}',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await shared.request('/v1/responses', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'router/frontier-lite', input: 'hi' }),
        })
      ).status,
    ).toBe(404)

    const empty = createGateway(
      new SourceService([], memoryCredentials(), () => {}, fetcher),
      'secret',
    )
    expect(
      (
        await empty.request('/v1/responses', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'router/frontier-lite', input: 'hi' }),
        })
      ).status,
    ).toBe(404)
  })
})
