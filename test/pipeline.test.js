import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  acquireProcessLock,
  createRuntime,
  parseAuthStatus,
  parseSelf,
  releaseProcessLock,
} from '../src/lib.js'
import { listenArgs, pollArgs, replyArgs, selfArgs, statusArgs } from '../src/dws.js'

const USER = 'peer-user-1'
const SELF = 'self-user'

function textMessage(overrides = {}) {
  return {
    messageId: 'm-old',
    conversationId: 'cid-1',
    senderId: USER,
    messageType: 'text',
    text: '在吗',
    createTime: 1_700_000_000_000,
    ...overrides,
  }
}

function envelope(messages, extra = {}) {
  return { complete: true, messages, failedCount: 0, ...extra }
}

function okReceipt(id = 'reply-1') {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      messageId: id,
      conversationId: 'cid-1',
      deliveryStatus: 'success',
    }),
    stderr: '',
  }
}

function createHarness(options = {}) {
  const calls = { list: [], reply: [], ai: [] }
  let listed = options.listed ?? envelope([])
  const dws = {
    async listRecent(userId) {
      calls.list.push(userId)
      return typeof listed === 'function' ? listed(userId) : listed
    },
    async reply(input) {
      calls.reply.push(input)
      if (options.reply) return options.reply(input)
      return okReceipt()
    },
  }
  const ai = {
    async generateReply(input) {
      calls.ai.push(input)
      if (options.ai) return options.ai(input)
      return { text: `收到：${input.message.text}` }
    },
  }
  const logs = []
  const rt = createRuntime({
    dws,
    ai,
    config: {
      conversations: [{ userId: USER }],
      labelAi: options.labelAi !== false,
      confirmSend: true,
    },
    self: { userId: SELF, openDingTalkId: 'self-open' },
    log: (...parts) => logs.push(parts.join(' ')),
    store: options.store,
  })
  return {
    rt,
    calls,
    logs,
    setListed(next) {
      listed = next
    },
  }
}

test('reply 命令正文走 stdin，参数里不出现正文', () => {
  const text = '密钥 token=abc 不应出现在参数里'
  const args = replyArgs({ conversationId: 'cid-1', messageId: 'm1' })
  assert.deepEqual(args, [
    'chat',
    '+messages-reply',
    '--group',
    'cid-1',
    '--message-id',
    'm1',
    '--content',
    '-',
    '--body-stdin',
    '--format',
    'json',
    '--yes',
  ])
  assert.equal(args.includes(text), false)
  assert.deepEqual(pollArgs(USER), [
    'chat',
    '+chat-messages',
    '--user',
    USER,
    '--order',
    'desc',
    '--limit',
    '10',
    '--format',
    'json',
  ])
  assert.deepEqual(listenArgs(), [
    'event',
    '+listen-im',
    '--kind',
    'all-direct',
    '--flatten',
    '-f',
    'ndjson',
  ])
  assert.deepEqual(statusArgs(), ['auth', 'status', '--readonly', '--format', 'json'])
  assert.deepEqual(selfArgs(), ['contact', 'user', 'get-self', '--format', 'json'])
})

test('首次启动把窗口内消息记为 baseline，不回复历史', async () => {
  const h = createHarness({
    listed: envelope([
      textMessage({ messageId: 'm1', text: '历史1', createTime: 1000 }),
      textMessage({ messageId: 'm2', text: '历史2', createTime: 2000 }),
    ]),
  })
  const result = await h.rt.baseline()
  assert.equal(result.ok, true)
  assert.equal(h.calls.ai.length, 0)
  assert.equal(h.calls.reply.length, 0)
  assert.equal(h.rt.getState().seen.includes('m1'), true)
  assert.equal(h.rt.getState().seen.includes('m2'), true)
  assert.equal(h.rt.getState().baselineCompletedAt, 2000)
})

test('重复消息只发送一次', async () => {
  const h = createHarness({ listed: envelope([]) })
  await h.rt.baseline()
  const incoming = textMessage({ messageId: 'm-new', text: '新消息', createTime: 3000 })
  await h.rt.ingestPoll(USER, envelope([incoming]))
  await h.rt.ingestPoll(USER, envelope([incoming]))
  await h.rt.ingestEvent({
    message_id: 'm-new',
    conversation_id: 'cid-1',
    sender_open_dingtalk_id: 'peer-open',
    content: '新消息',
    create_time: 3000,
  })
  assert.equal(h.calls.ai.length, 1)
  assert.equal(h.calls.reply.length, 1)
  assert.match(h.calls.reply[0].content, /收到：新消息/)
  assert.match(h.calls.reply[0].content, /由 AI 自动回复/)
})

test('重启后不回复停机前已经见过的消息', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dt-reply-'))
  const statePath = path.join(dir, 'state.json')
  const first = createHarness({
    listed: envelope([textMessage({ messageId: 'hist', createTime: 5000 })]),
    store: statePath,
  })
  await first.rt.baseline()
  await first.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'hist', createTime: 5000 })]),
  )
  assert.equal(first.calls.reply.length, 0)

  const second = createHarness({
    listed: envelope([
      textMessage({ messageId: 'hist', createTime: 5000 }),
      textMessage({ messageId: 'while-down', text: '停机期间', createTime: 6000 }),
    ]),
    store: statePath,
  })
  await second.rt.recoverPending()
  await second.rt.baseline()
  await second.rt.ingestPoll(
    USER,
    envelope([
      textMessage({ messageId: 'hist', createTime: 5000 }),
      textMessage({ messageId: 'while-down', text: '停机期间', createTime: 6000 }),
    ]),
  )
  assert.equal(second.calls.reply.length, 0)
  assert.equal(second.rt.getState().seen.includes('while-down'), true)

  const raw = await readFile(statePath, 'utf8')
  assert.equal(raw.includes('token'), false)
})

test('回执无法确认成功时暂停会话且不再补发', async () => {
  const h = createHarness({
    listed: envelope([]),
    reply: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        messageId: 'maybe',
        conversationId: 'cid-1',
        deliveryStatus: 'unknown',
      }),
      stderr: '',
    }),
  })
  await h.rt.baseline()
  await h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'm-unclear', text: '请问', createTime: 4000 })]),
  )
  assert.equal(h.calls.reply.length, 1)
  assert.equal(h.rt.getState().paused[USER].messageId, 'm-unclear')

  await h.rt.ingestPoll(
    USER,
    envelope([
      textMessage({ messageId: 'm-unclear', text: '请问', createTime: 4000 }),
      textMessage({ messageId: 'm-next', text: '还有', createTime: 5000 }),
    ]),
  )
  assert.equal(h.calls.reply.length, 1)
  assert.equal(h.rt.getState().seen.includes('m-next'), true)
})

test('启动时若有 pending，暂停且不补发', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dt-reply-'))
  const statePath = path.join(dir, 'state.json')
  const first = createHarness({ listed: envelope([]), store: statePath })
  await first.rt.baseline()
  first.rt.getState().pending = {
    messageId: 'm-half',
    userId: USER,
    conversationId: 'cid-1',
    startedAt: '2026-01-01T00:00:00.000Z',
  }
  first.rt.getState().seen.push('m-half')
  await first.rt.persist()

  const second = createHarness({
    listed: envelope([textMessage({ messageId: 'm-half', createTime: 9000 })]),
    store: statePath,
  })
  await second.rt.recoverPending()
  await second.rt.baseline()
  await second.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'm-later', text: '之后', createTime: 10000 })]),
  )
  assert.equal(second.calls.reply.length, 0)
  assert.ok(second.rt.getState().paused[USER])
  assert.equal(second.rt.getState().pending, null)
})

test('同一时刻只跑一条 AI，且 pending 会先落盘', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dt-reply-'))
  const statePath = path.join(dir, 'state.json')
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let pendingWhenAiStarted = null
  const h = createHarness({
    listed: envelope([]),
    store: statePath,
    ai: async (input) => {
      pendingWhenAiStarted = JSON.parse(await readFile(statePath, 'utf8')).pending
      if (input.message.messageId === 'slow') await gate
      return { text: '好' }
    },
  })
  await h.rt.baseline()
  const first = h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'slow', text: '慢', createTime: 100 })]),
  )
  const second = h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'fast', text: '快', createTime: 200 })]),
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.calls.ai.length, 1)
  assert.equal(pendingWhenAiStarted.messageId, 'slow')
  release()
  await first
  await second
  assert.equal(h.calls.reply.length, 2)
  assert.deepEqual(
    h.calls.reply.map((item) => item.messageId),
    ['slow', 'fast'],
  )
})

test('图片会交给 AI；非文字非图片则暂停且不发送', async () => {
  const h = createHarness({ listed: envelope([]) })
  await h.rt.baseline()
  await h.rt.ingestPoll(
    USER,
    envelope([
      textMessage({
        messageId: 'img',
        messageType: 'image',
        text: '',
        resourceRefs: [{ type: 'image', id: 'res-1' }],
        createTime: 100,
      }),
    ]),
  )
  assert.equal(h.calls.ai.length, 1)
  assert.equal(h.calls.ai[0].message.messageType, 'image')
  assert.equal(h.calls.ai[0].message.resourceRefs[0].id, 'res-1')
  assert.equal(h.calls.reply.length, 1)

  await h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'file', messageType: 'file', text: 'a.pdf', createTime: 200 })]),
  )
  assert.equal(h.calls.reply.length, 1)
  assert.ok(h.rt.getState().paused[USER])
})

test('关闭身份标注时不追加文案', async () => {
  const h = createHarness({ listed: envelope([]), labelAi: false })
  await h.rt.baseline()
  await h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'n', text: '你好', createTime: 50 })]),
  )
  assert.equal(h.calls.reply[0].content, '收到：你好')
})

test('自己发的消息不回复', async () => {
  const h = createHarness({ listed: envelope([]) })
  await h.rt.baseline()
  await h.rt.ingestPoll(
    USER,
    envelope([textMessage({ messageId: 'mine', senderId: SELF, text: '我自己', createTime: 80 })]),
  )
  assert.equal(h.calls.ai.length, 0)
  assert.equal(h.calls.reply.length, 0)
})

test('进程锁在持有者还活着时拒绝第二个进程', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dt-lock-'))
  const lockPath = path.join(dir, 'state.json.lock')
  const first = acquireProcessLock(lockPath)
  assert.throws(() => acquireProcessLock(lockPath), /已有进程在运行/)
  releaseProcessLock(lockPath, first)
  await writeFile(lockPath, '2147483646')
  const second = acquireProcessLock(lockPath)
  releaseProcessLock(lockPath, second)
})

test('登录态和本人身份只接受明确字段', () => {
  assert.deepEqual(parseAuthStatus({ exitCode: 0, stdout: JSON.stringify({ authenticated: true, token_valid: true, access_token: 'secret' }) }), {
    ok: true,
  })
  assert.equal(parseAuthStatus({ exitCode: 0, stdout: JSON.stringify({ authenticated: false }) }).ok, false)
  assert.equal(parseAuthStatus({ exitCode: 0, stdout: JSON.stringify({ token_valid: true }) }).ok, false)
  assert.equal(parseAuthStatus({ exitCode: 0, stdout: JSON.stringify({ authenticated: true, token_valid: false }) }).ok, false)
  assert.deepEqual(parseSelf({ exitCode: 0, stdout: JSON.stringify({ orgEmployeeModel: { userId: 'me-1', openDingTalkId: 'open-1' }, access_token: 'secret' }) }), {
    userId: 'me-1',
    openDingTalkId: 'open-1',
  })
  assert.equal(parseSelf({ exitCode: 0, stdout: JSON.stringify({ name: '我' }) }), null)
})

test('baseline 结果不完整时不进入可回复状态', async () => {
  const h = createHarness({
    listed: { complete: false, messages: [textMessage()], failedCount: 1 },
  })
  const result = await h.rt.baseline()
  assert.equal(result.ok, false)
  assert.equal(h.rt.getState().baselineReady, false)
  await h.rt.ingestPoll(USER, envelope([textMessage({ messageId: 'x', createTime: 99999 })]))
  assert.equal(h.calls.reply.length, 0)
})
