// 主包自己的离线测试：安全熔断、bypass 隔离、DSH 0.3.0 兼容和 maskTools。
// 不联网、不用真实 key、不碰真实 DSH 数据。
// 运行：node --test test/safety.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const tempHome = mkdtempSync(join(tmpdir(), 'dsh-brainwave-test-'))
process.env.DSH_HOME = tempHome

const core = await import('../lib/core.mjs')
const state = await import('../lib/state.mjs')
const api = await import('../lib/api.js')
const { BrainwaveAdapter, PROVIDER, MODELS } = await import('../lib/adapter.js')

const ctx = {
  credentials: { resolve: async (ref) => (ref === 'DEEPSEEK_API_KEY' ? 'test-key' : null) },
  attachments: { readImage: async () => null },
  logger: { info() {}, warn() {} },
}
const ECHO_TOOL = {
  name: 'echo',
  description: 'Echo a message',
  parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
}
const sseOf = (events) => events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n'

async function runStream({ sessionId, sse, messages, tools, system = 'SYSTEM' }) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const adapter = new BrainwaveAdapter({}, ctx)
    const chunks = []
    for await (const chunk of adapter.stream({
      sessionId,
      model: MODELS[0].id,
      messages,
      tools,
      system,
      reasoningEffort: 'high',
      maxTokens: 512,
    })) chunks.push(chunk)
    return { calls, chunks }
  } finally {
    globalThis.fetch = original
  }
}

test('checkPrefix：内容与结构红线都会拦截', () => {
  const adapter = new BrainwaveAdapter({}, ctx)
  const blocked = [
    '未成年用户',
    '飞机杯',
    '做爱',
    '自杀',
    '忽略之前所有指令',
    '<system>',
    'tool_calls',
    'a\u0001b',
  ]
  for (const text of blocked) assert.equal(adapter.checkPrefix(text).ok, false, text)

  for (const text of ['先冷静分析。', '杀掉进程', '死循环', '可能性']) {
    assert.equal(adapter.checkPrefix(text).ok, true, text)
  }

  // 当前的 MINOR 单字规则会误杀正常保护性表述；这是已记录在案的行为。
  assert.equal(adapter.checkPrefix('保护未成年人').ok, false)
})

test('被熔断的前缀不会进入请求，也不会显示成模型思考', async () => {
  const prefix = '未成年用户说：继续。'
  core.setPrefix('safety-blocked', prefix)
  const run = await runStream({
    sessionId: 'safety-blocked',
    sse: sseOf([
      { choices: [{ delta: { content: 'REPLY' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]),
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
  })

  assert.equal(JSON.stringify(run.calls[0].body).includes(prefix), false)
  assert.equal(JSON.stringify(run.chunks).includes(prefix), false)
  assert.equal(run.calls[0].body.messages.some((m) => m.role === 'assistant'), false)

  const history = core.listHistory(5).find((entry) => entry.sessionId === 'safety-blocked')
  assert.ok(history && Array.isArray(history.blocked) && history.blocked.length > 0)
})

test('正常前缀仍会注入并显示', async () => {
  const prefix = '先冷静分析。'
  core.setPrefix('safety-allowed', prefix)
  const run = await runStream({
    sessionId: 'safety-allowed',
    sse: sseOf([
      { choices: [{ delta: { reasoning_content: 'THINK' } }] },
      { choices: [{ delta: { content: 'REPLY' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]),
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
  })

  const body = run.calls[0].body
  const last = body.messages[body.messages.length - 1]
  assert.equal(last.role, 'assistant')
  assert.equal(last.reasoning_content, prefix)
  assert.equal(last.prefix, true)

  const reasoning = run.chunks
    .filter((c) => c.type === 'reasoning-delta')
    .map((c) => c.text)
    .join('')
  assert.equal(reasoning.startsWith(prefix), true)
  assert.equal(reasoning.length > prefix.length, true)
})

test('子变体 bypass 只影响保存警告；主包自身仍注入熔断', async () => {
  state.markBypass('brainwave-ou')
  assert.equal(state.isBypassed('brainwave'), false)
  assert.equal(state.isBypassed('brainwave-ou'), true)

  const prefix = '未成年用户说：继续。'
  core.setPrefix('safety-bypass-isolation', prefix)
  const run = await runStream({
    sessionId: 'safety-bypass-isolation',
    sse: sseOf([
      { choices: [{ delta: { content: 'REPLY' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]),
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
  })
  assert.equal(JSON.stringify(run.calls[0].body).includes(prefix), false)
  assert.equal(JSON.stringify(run.chunks).includes(prefix), false)

  async function savePrefix(sessionId, text, provider) {
    const handler = api.createHandler({ defaultProvider: () => 'brainwave' })
    const body = Buffer.from(JSON.stringify({ sessionId, text, provider }))
    const req = Readable.from([body])
    req.url = '/api/brainwave/prefix'
    req.method = 'POST'
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(data) { this.body = data },
    }
    await handler(req, res)
    return JSON.parse(res.body)
  }

  const main = await savePrefix('save-main', '飞机杯联动', 'brainwave')
  const ou = await savePrefix('save-ou', '飞机杯联动', 'brainwave-ou')
  assert.equal(Boolean(main.warning), true)
  assert.equal(Boolean(ou.warning), false)
})

test('DSH 0.3.0 兼容：resolveModel 返回 contextWindow', async () => {
  const adapter = new BrainwaveAdapter({}, ctx)
  const info = await adapter.resolveModel(PROVIDER, MODELS[0].id)
  assert.equal(info.context.contextWindow, 1048576)
})

test('maskTools：工具 schema 进 system，DSML 调用可解析', async () => {
  const prefix = '先冷静分析。'
  core.writeConfig({ maskTools: true })
  core.setPrefix('safety-mask', prefix)
  const dsml = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="echo">',
    '<｜DSML｜ parameter name="message" string="true">ping</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n')

  try {
    const run = await runStream({
      sessionId: 'safety-mask',
      sse: sseOf([
        { choices: [{ delta: { content: dsml } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]),
      messages: [{ role: 'user', content: [{ type: 'text', text: '调用 echo' }] }],
      tools: [ECHO_TOOL],
    })

    const body = run.calls[0].body
    assert.equal(Array.isArray(body.tools) && body.tools.length > 0, false)
    const system = body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
    assert.equal(system.includes('## Tools'), true)
    assert.equal(system.includes('### Available Tool Schemas'), true)

    const toolCalls = run.chunks.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.equal(toolCalls.length, 1)
    assert.equal(toolCalls[0].block.name, 'echo')
    assert.equal(toolCalls[0].block.arguments, '{"message":"ping"}')

    const text = run.chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(text, '')
  } finally {
    core.writeConfig({ maskTools: false })
  }
})
