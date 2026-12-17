import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'

const SUCCESS_STATUS = new Set(['success', 'succeeded', 'delivered', 'sent'])
const SEEN_LIMIT = 5000
const LABEL = '由 AI 自动回复'

export function redact(text) {
  return String(text)
    .replace(/bearer\s+\S+/gi, 'bearer [redacted]')
    .replace(
      /(access_token|refresh_token|app_?secret|client_secret|password|token|secret)(\s*[:=]\s*["']?|\s+)[^\s"',}]+/gi,
      '$1$2[redacted]',
    )
}

function freshState() {
  return {
    version: 1,
    baselineReady: false,
    baselineCompletedAt: 0,
    seen: [],
    pending: null,
    paused: {},
    routes: {},
    peers: {},
  }
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeState(raw) {
  const state = freshState()
  const source = asObject(raw)
  state.baselineReady = source.baselineReady === true
  state.baselineCompletedAt =
    typeof source.baselineCompletedAt === 'number' && source.baselineCompletedAt > 0
      ? source.baselineCompletedAt
      : 0
  state.seen = Array.isArray(source.seen) ? source.seen.filter((id) => typeof id === 'string') : []
  state.pending = source.pending && typeof source.pending === 'object' ? source.pending : null
  state.paused = asObject(source.paused)
  state.routes = asObject(source.routes)
  state.peers = asObject(source.peers)
  return state
}

function str(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed)
    return numeric > 0 ? numeric : null
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? null : parsed
}

function classify(messageType) {
  if (typeof messageType !== 'string' || !messageType.trim()) return null
  const kind = messageType.trim().toLowerCase()
  if (kind === 'text' || kind === 'markdown') return 'text'
  if (kind === 'image' || kind === 'picture' || kind === 'photo') return 'image'
  return 'other'
}

export function normalizePoll(raw, userId) {
  const source = asObject(raw)
  const explicit = classify(source.messageType)
  let messageType = explicit
  if (!messageType) {
    messageType =
      Array.isArray(source.resourceRefs) && source.resourceRefs.length > 0
        ? 'unknown'
        : typeof source.text === 'string'
          ? 'text'
          : 'unknown'
  }
  return {
    source: 'poll',
    messageId: str(source.messageId),
    conversationId: str(source.conversationId),
    senderId: str(source.senderId),
    senderOpenId: null,
    userId,
    text: typeof source.text === 'string' ? source.text : '',
    messageType,
    createdAtMs: parseTime(source.createTime),
    resourceRefs: Array.isArray(source.resourceRefs) ? source.resourceRefs : [],
  }
}

export function normalizeEvent(raw) {
  const source = asObject(raw)
  const messageId = str(source.message_id) || str(source.messageId)
  if (!messageId) return null
  const typeField = source.message_type || source.messageType
  const text = typeof source.content === 'string' ? source.content : ''
  let messageType = typeof typeField === 'string' ? classify(typeField) || 'other' : null
  if (!messageType) {
    if (!text) return null
    messageType = 'text'
  }
  return {
    source: 'event',
    messageId,
    conversationId: str(source.conversation_id) || str(source.conversationId),
    senderId: null,
    senderOpenId: str(source.sender_open_dingtalk_id) || str(source.senderOpenDingTalkId),
    userId: null,
    text,
    messageType,
    createdAtMs: parseTime(source.create_time ?? source.createTime ?? source.event_time),
    resourceRefs: Array.isArray(source.resourceRefs) ? source.resourceRefs : [],
  }
}

export function parseEnvelope(payload) {
  let body = payload
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'stdout')) {
    if (payload.exitCode !== 0 || typeof payload.stdout !== 'string') {
      return { ok: false, reason: '拉取会话失败' }
    }
    try {
      body = JSON.parse(payload.stdout)
    } catch {
      return { ok: false, reason: '会话返回不是 JSON' }
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: '会话返回无法识别' }
  }
  if (body.complete !== true || body.partial === true) {
    return { ok: false, reason: '会话窗口不完整' }
  }
  if (typeof body.failedCount === 'number' && body.failedCount > 0) {
    return { ok: false, reason: '会话窗口含失败项' }
  }
  if (Array.isArray(body.failures) && body.failures.length > 0) {
    return { ok: false, reason: '会话窗口含失败项' }
  }
  if (!Array.isArray(body.messages)) return { ok: false, reason: '会话窗口缺少消息列表' }
  return { ok: true, messages: body.messages }
}

export function interpretReceipt(result) {
  if (!result || result.exitCode !== 0 || result.timedOut === true || typeof result.stdout !== 'string') {
    return { ok: false, reason: '发送没有成功回执' }
  }
  let body
  try {
    body = JSON.parse(result.stdout)
  } catch {
    return { ok: false, reason: '回执不是 JSON' }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.error) {
    return { ok: false, reason: '回执无法确认成功' }
  }
  if (body.partial === true) return { ok: false, reason: '回执不完整' }
  if (typeof body.failedCount === 'number' && body.failedCount > 0) {
    return { ok: false, reason: '回执含失败项' }
  }
  if (Array.isArray(body.failures) && body.failures.length > 0) {
    return { ok: false, reason: '回执含失败项' }
  }
  const status = typeof body.deliveryStatus === 'string' ? body.deliveryStatus.toLowerCase() : ''
  if (!SUCCESS_STATUS.has(status)) return { ok: false, reason: '投递状态无法确认成功' }
  const replyMessageId = str(body.messageId) || str(body.openMessageId)
  const conversationId = str(body.conversationId) || str(body.openConversationId)
  if (!replyMessageId || !conversationId) return { ok: false, reason: '回执缺少消息或会话编号' }
  return { ok: true, replyMessageId }
}

export function parseAuthStatus(result) {
  if (!result || result.exitCode !== 0 || typeof result.stdout !== 'string') {
    return { ok: false, reason: '无法确认登录态' }
  }
  let body
  try {
    body = JSON.parse(result.stdout)
  } catch {
    return { ok: false, reason: '登录态返回不是 JSON' }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: '登录态无法识别' }
  }
  if (body.authenticated !== true) return { ok: false, reason: '未登录' }
  if ('token_valid' in body && body.token_valid !== true) return { ok: false, reason: '登录态无效' }
  return { ok: true }
}

export function parseSelf(result) {
  if (!result || result.exitCode !== 0 || typeof result.stdout !== 'string') return null
  let body
  try {
    body = JSON.parse(result.stdout)
  } catch {
    return null
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const employee = asObject(body.orgEmployeeModel)
  const userId = str(body.userId) || str(employee.userId)
  if (!userId) return null
  return {
    userId,
    openDingTalkId: str(body.openDingTalkId) || str(employee.openDingTalkId),
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

export function acquireProcessLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      writeSync(fd, String(process.pid))
      return fd
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      let holder = ''
      try {
        holder = readFileSync(lockPath, 'utf8').trim()
      } catch {
        holder = ''
      }
      const pid = Number(holder)
      if (pidAlive(pid)) {
        const occupied = new Error(`已有进程在运行 pid=${pid}`)
        occupied.code = 'ELOCKED'
        throw occupied
      }
      try {
        unlinkSync(lockPath)
      } catch {
        // 另一个进程可能刚清掉陈旧锁。
      }
    }
  }
  const occupied = new Error('无法取得进程锁')
  occupied.code = 'ELOCKED'
  throw occupied
}

export function releaseProcessLock(lockPath, fd) {
  try {
    closeSync(fd)
  } catch {
    // 锁文件已经关闭时继续清掉自己的文件。
  }
  try {
    if (readFileSync(lockPath, 'utf8').trim() === String(process.pid)) unlinkSync(lockPath)
  } catch {
    // 锁已由接管进程替换时不删除对方的锁。
  }
}

export function applyLabel(text, enabled) {
  const body = String(text).replace(/\s+$/, '')
  if (!enabled) return body
  if (body.endsWith(LABEL)) return body
  return `${body}\n${LABEL}`
}

function remember(state, messageId) {
  if (!messageId || state.seen.includes(messageId)) return false
  state.seen.push(messageId)
  if (state.seen.length <= SEEN_LIMIT) return true
  const protectedIds = new Set(
    Object.values(state.paused)
      .map((item) => item && item.messageId)
      .filter((id) => typeof id === 'string'),
  )
  if (state.pending && typeof state.pending.messageId === 'string') {
    protectedIds.add(state.pending.messageId)
  }
  const kept = state.seen.slice(-4000)
  for (const id of protectedIds) {
    if (!kept.includes(id)) kept.push(id)
  }
  state.seen = kept
  return true
}

function noteRoute(routes, peers, userId, conversationId) {
  if (!conversationId) return { ok: true, routes, peers }
  const knownPeer = peers[userId]
  if (knownPeer && knownPeer !== conversationId) {
    return { ok: false, reason: '同一用户出现多个会话，已暂停' }
  }
  const owner = routes[conversationId]
  if (owner && owner !== userId) return { ok: false, reason: '会话对应多个用户，已暂停' }
  return {
    ok: true,
    peers: { ...peers, [userId]: conversationId },
    routes: { ...routes, [conversationId]: userId },
  }
}

function createStore(store) {
  if (typeof store !== 'string') {
    let state = freshState()
    return {
      load() {
        return state
      },
      async save(next) {
        state = next
      },
    }
  }
  let state
  try {
    state = normalizeState(JSON.parse(readFileSync(store, 'utf8')))
  } catch (error) {
    if (error && error.code === 'ENOENT') state = freshState()
    else throw error
  }
  return {
    load() {
      return state
    },
    async save(next) {
      state = next
      await mkdir(path.dirname(store), { recursive: true })
      const temp = `${store}.${process.pid}.tmp`
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      await rename(temp, store)
    },
  }
}

export function createRuntime(options) {
  const store = createStore(options.store)
  const state = store.load()
  const config = options.config
  const self = options.self || { userId: '', openDingTalkId: null }
  const log = (...parts) => options.log?.(redact(parts.join(' ')))
  const isStopping = options.isStopping || (() => false)
  let chain = Promise.resolve()

  function enqueue(job) {
    const run = chain.then(job, job)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function persist() {
    await store.save(state)
  }

  function configured(userId) {
    return config.conversations.some((item) => item.userId === userId)
  }

  async function pause(userId, reason, messageId) {
    if (messageId) remember(state, messageId)
    if (userId) {
      state.paused[userId] = {
        reason,
        at: new Date().toISOString(),
        messageId: messageId || null,
      }
    }
    state.pending = null
    await persist()
    log(`暂停会话 ${userId || '未知'}：${reason}${messageId ? ` messageId=${messageId}` : ''}`)
  }

  async function baseline() {
    let maxTime = state.baselineCompletedAt || 0
    const seen = new Set(state.seen)
    let routes = { ...state.routes }
    let peers = { ...state.peers }
    for (const conversation of config.conversations) {
      let raw
      try {
        raw = await options.dws.listRecent(conversation.userId)
      } catch {
        return { ok: false, reason: `拉取 ${conversation.userId} 失败` }
      }
      const parsed = parseEnvelope(raw)
      if (!parsed.ok) return { ok: false, reason: `${conversation.userId}：${parsed.reason}` }
      for (const item of parsed.messages) {
        const message = normalizePoll(item, conversation.userId)
        if (message.messageId) seen.add(message.messageId)
        if (message.createdAtMs != null && message.createdAtMs > maxTime) maxTime = message.createdAtMs
        const noted = noteRoute(routes, peers, conversation.userId, message.conversationId)
        if (!noted.ok) return { ok: false, reason: `${conversation.userId}：${noted.reason}` }
        routes = noted.routes
        peers = noted.peers
      }
    }
    state.seen = [...seen].slice(-SEEN_LIMIT)
    state.routes = routes
    state.peers = peers
    state.baselineCompletedAt = maxTime
    state.baselineReady = true
    await persist()
    log(`baseline 完成，水位 ${maxTime}，已记录 ${state.seen.length} 条`)
    return { ok: true }
  }

  async function recoverPending() {
    if (!state.pending) return
    const pending = state.pending
    const userId = typeof pending.userId === 'string' ? pending.userId : null
    const messageId = typeof pending.messageId === 'string' ? pending.messageId : null
    await pause(userId, '启动时发现未完成处理，不补发', messageId)
  }

  async function handleInner(message) {
    if (!state.baselineReady || !message?.messageId) return
    if (isStopping() && !state.pending) return
    if (state.seen.includes(message.messageId)) return

    let userId = null
    if (message.source === 'poll') {
      if (!configured(message.userId)) return
      userId = message.userId
      const noted = noteRoute(state.routes, state.peers, userId, message.conversationId)
      if (!noted.ok) {
        await pause(userId, noted.reason, message.messageId)
        return
      }
      state.routes = noted.routes
      state.peers = noted.peers
    } else if (message.source === 'event') {
      userId = state.routes[message.conversationId] || null
      if (!userId || !configured(userId)) return
    } else {
      return
    }

    if (state.paused[userId]) {
      remember(state, message.messageId)
      await persist()
      return
    }

    if (message.source === 'poll') {
      const senderIsSelf =
        message.senderId === self.userId ||
        (self.openDingTalkId && message.senderId === self.openDingTalkId)
      if (senderIsSelf) {
        remember(state, message.messageId)
        await persist()
        return
      }
      if (message.senderId !== userId) {
        await pause(userId, '发送人与配置的 userId 不一致', message.messageId)
        return
      }
    } else {
      if (!message.senderOpenId || !self.openDingTalkId) return
      const senderIsSelf =
        message.senderOpenId === self.openDingTalkId || message.senderOpenId === self.userId
      if (senderIsSelf) {
        remember(state, message.messageId)
        await persist()
        return
      }
    }

    if (message.messageType !== 'text' && message.messageType !== 'image') {
      await pause(userId, '消息不是文字或图片', message.messageId)
      return
    }
    if (message.createdAtMs == null) {
      await pause(userId, '消息缺少可比较的时间', message.messageId)
      return
    }
    if (message.createdAtMs <= state.baselineCompletedAt) {
      remember(state, message.messageId)
      await persist()
      return
    }
    if (!message.conversationId) {
      await pause(userId, '消息缺少会话编号', message.messageId)
      return
    }
    if (config.confirmSend !== true) {
      await pause(userId, '未开启 confirmSend，拒绝发送', message.messageId)
      return
    }

    state.pending = {
      messageId: message.messageId,
      userId,
      conversationId: message.conversationId,
      startedAt: new Date().toISOString(),
    }
    await persist()

    let generated
    try {
      generated = await options.ai.generateReply({
        message: { ...message, userId },
        self,
        config,
      })
    } catch (error) {
      await pause(userId, `AI 失败：${error instanceof Error ? error.message : '未知错误'}`, message.messageId)
      return
    }
    if (generated && generated.skip === true) {
      remember(state, message.messageId)
      state.pending = null
      await persist()
      log(`跳过 ${message.messageId}：${generated.reason || 'AI 选择不回复'}`)
      return
    }
    if (!generated || typeof generated.text !== 'string' || !generated.text.trim()) {
      await pause(userId, 'AI 没有给出可发送的正文', message.messageId)
      return
    }

    const content = applyLabel(generated.text, config.labelAi !== false)
    let sent
    try {
      sent = await options.dws.reply({
        conversationId: message.conversationId,
        messageId: message.messageId,
        content,
      })
    } catch {
      await pause(userId, '发送调用失败', message.messageId)
      return
    }
    const receipt = interpretReceipt(sent)
    if (!receipt.ok) {
      await pause(userId, receipt.reason, message.messageId)
      return
    }
    remember(state, message.messageId)
    remember(state, receipt.replyMessageId)
    state.pending = null
    await persist()
    log(`已回复 ${message.messageId}`)
  }

  function handle(message) {
    return enqueue(() => handleInner(message))
  }

  return {
    getState() {
      return state
    },
    persist,
    baseline,
    recoverPending,
    idle() {
      return chain
    },
    ingestPoll(userId, payload) {
      return enqueue(async () => {
        if (!configured(userId)) return
        const parsed = parseEnvelope(payload)
        if (!parsed.ok) {
          log(`轮询 ${userId} 跳过：${parsed.reason}`)
          return
        }
        const messages = parsed.messages
          .map((item) => normalizePoll(item, userId))
          .sort((a, b) => (a.createdAtMs ?? Number.MAX_SAFE_INTEGER) - (b.createdAtMs ?? Number.MAX_SAFE_INTEGER))
        for (const message of messages) await handleInner(message)
      })
    },
    ingestEvent(raw) {
      const message = normalizeEvent(raw)
      if (!message) return Promise.resolve()
      return handle(message)
    },
    clearPause(userId) {
      if (!state.paused[userId]) return false
      delete state.paused[userId]
      return true
    },
  }
}
