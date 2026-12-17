import { createInterface } from 'node:readline'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { generateReply } from './ai.js'
import { createDws } from './dws.js'
import {
  acquireProcessLock,
  createRuntime,
  parseAuthStatus,
  parseSelf,
  redact,
  releaseProcessLock,
} from './lib.js'

function log(message) {
  console.error(`${new Date().toISOString()} ${redact(message)}`)
}

function parseArgs(argv) {
  const args = { config: 'config.json', resume: null }
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--config' || item === '--resume') {
      const value = argv[index + 1]
      if (!value) throw new Error(`缺少 ${item} 的值`)
      if (item === '--config') args.config = value
      else args.resume = value
      index += 1
      continue
    }
    throw new Error(`未知参数 ${item}`)
  }
  return args
}

function loadConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置文件必须是 JSON 对象')
  const conversations = []
  if (!Array.isArray(raw.conversations) || raw.conversations.length === 0) {
    throw new Error('conversations 至少要有一个对方 userId')
  }
  const seen = new Set()
  for (const item of raw.conversations) {
    if (!item || typeof item.userId !== 'string' || !item.userId.trim()) {
      throw new Error('每个会话都要有 userId')
    }
    const userId = item.userId.trim()
    if (seen.has(userId)) throw new Error(`重复的 userId：${userId}`)
    seen.add(userId)
    conversations.push({ userId })
  }
  const pollIntervalMs = raw.pollIntervalMs ?? 20_000
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 5000) {
    throw new Error('pollIntervalMs 必须是不小于 5000 的整数')
  }
  return {
    conversations,
    pollIntervalMs,
    labelAi: raw.labelAi !== false,
    confirmSend: raw.confirmSend === true,
    statePath: typeof raw.statePath === 'string' && raw.statePath.trim() ? raw.statePath.trim() : 'data/state.json',
    dwsBin: typeof raw.dwsBin === 'string' && raw.dwsBin.trim() ? raw.dwsBin.trim() : 'dws',
  }
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    log(error instanceof Error ? error.message : '参数错误')
    process.exit(2)
  }

  let config
  try {
    config = loadConfig(JSON.parse(await readFile(args.config, 'utf8')))
  } catch (error) {
    log(`配置不可用：${error instanceof Error ? error.message : '读取失败'}`)
    process.exit(2)
  }
  if (config.confirmSend !== true) {
    log('confirmSend 不是 true，拒绝启动。确认会以本人身份发消息后，再把配置改成 true')
    process.exit(2)
  }

  await mkdir(path.dirname(config.statePath), { recursive: true })
  const lockPath = `${config.statePath}.lock`
  let lockFd
  try {
    lockFd = acquireProcessLock(lockPath)
  } catch (error) {
    log(error instanceof Error ? error.message : '无法取得进程锁')
    process.exit(1)
  }
  const release = () => {
    if (lockFd == null) return
    const fd = lockFd
    lockFd = null
    releaseProcessLock(lockPath, fd)
  }

  const dws = createDws(process.env.DWS_BIN || config.dwsBin)
  const auth = parseAuthStatus(await dws.authStatus())
  if (!auth.ok) {
    log(`${auth.reason}。先执行 dws auth login，再用 dws auth status --readonly 确认`)
    release()
    process.exit(1)
  }
  const self = parseSelf(await dws.getSelf())
  if (!self) {
    log('无法从 dws contact user get-self 确认本人 userId，已停止')
    release()
    process.exit(1)
  }
  if (config.conversations.some((item) => item.userId === self.userId)) {
    log('conversations 里不能包含本人 userId')
    release()
    process.exit(2)
  }

  let stopping = false
  const runtime = createRuntime({
    dws,
    ai: { generateReply },
    config,
    self,
    log,
    store: config.statePath,
    isStopping: () => stopping,
  })

  await runtime.recoverPending()
  if (args.resume) {
    const cleared = runtime.clearPause(args.resume)
    if (cleared) {
      await runtime.persist()
      log(`已恢复 ${args.resume}。暂停期间和当前窗口里的消息不会补发`)
    } else {
      log(`${args.resume} 没有处于暂停`)
    }
  }

  const ready = await runtime.baseline()
  if (!ready.ok) {
    log(`baseline 未完成，不开始回复：${ready.reason}`)
    release()
    process.exit(1)
  }
  log(`已登录 userId=${self.userId}，监听 ${config.conversations.length} 个单聊`)

  let listener = null
  let restartTimer = null
  let polling = false

  async function pollOnce() {
    if (polling || stopping) return
    polling = true
    try {
      for (const conversation of config.conversations) {
        if (stopping) return
        const raw = await dws.listRecent(conversation.userId)
        await runtime.ingestPoll(conversation.userId, raw)
      }
    } catch (error) {
      log(`轮询失败：${error instanceof Error ? error.message : '未知错误'}`)
    } finally {
      polling = false
    }
  }

  function startListener() {
    if (stopping) return
    const child = dws.spawnListener()
    listener = child
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let event
      try {
        event = JSON.parse(trimmed)
      } catch {
        log('跳过无法解析的事件')
        return
      }
      runtime.ingestEvent(event).catch((error) => {
        log(`事件处理失败：${error instanceof Error ? error.message : '未知错误'}`)
      })
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\n/)) {
        const trimmed = line.trim()
        if (trimmed) log(trimmed.slice(0, 300))
      }
    })
    child.on('error', (error) => {
      log(`监听进程启动失败：${error.message}`)
    })
    child.on('close', (code) => {
      log(`事件监听退出 code=${code ?? 'null'}，轮询仍会继续`)
      if (!stopping) restartTimer = setTimeout(startListener, 5000)
    })
  }

  const timer = setInterval(() => {
    pollOnce().catch((error) => log(error instanceof Error ? error.message : '轮询失败'))
  }, config.pollIntervalMs)
  startListener()
  await pollOnce()

  let shutdownStarted = false
  const shutdown = async (signal) => {
    if (shutdownStarted) process.exit(0)
    shutdownStarted = true
    stopping = true
    log(`收到 ${signal}，停止接收新消息`)
    clearInterval(timer)
    clearTimeout(restartTimer)
    if (listener && !listener.killed) listener.kill('SIGTERM')
    await Promise.race([runtime.idle(), new Promise((resolve) => setTimeout(resolve, 30_000))])
    release()
    process.exit(0)
  }
  process.on('SIGINT', () => {
    shutdown('SIGINT').catch(() => process.exit(0))
  })
  process.on('SIGTERM', () => {
    shutdown('SIGTERM').catch(() => process.exit(0))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    log(error instanceof Error ? error.message : '启动失败')
    process.exit(1)
  })
}
