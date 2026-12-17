import { spawn } from 'node:child_process'

export function statusArgs() {
  return ['auth', 'status', '--readonly', '--format', 'json']
}

export function selfArgs() {
  return ['contact', 'user', 'get-self', '--format', 'json']
}

export function pollArgs(userId) {
  return ['chat', '+chat-messages', '--user', userId, '--order', 'desc', '--limit', '10', '--format', 'json']
}

export function listenArgs() {
  return ['event', '+listen-im', '--kind', 'all-direct', '--flatten', '-f', 'ndjson']
}

export function replyArgs({ conversationId, messageId }) {
  return [
    'chat',
    '+messages-reply',
    '--group',
    conversationId,
    '--message-id',
    messageId,
    '--content',
    '-',
    '--body-stdin',
    '--format',
    'json',
    '--yes',
  ]
}

function runCommand(bin, args, { stdin, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish({ exitCode: 124, stdout, stderr, timedOut: true })
    }, timeoutMs)
    function finish(result) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('close', (code) => {
      finish({ exitCode: code ?? 1, stdout, stderr })
    })
    if (typeof stdin === 'string') child.stdin.end(stdin)
    else child.stdin.end()
  })
}

export function createDws(bin = 'dws') {
  return {
    bin,
    listRecent(userId) {
      return runCommand(bin, pollArgs(userId))
    },
    reply({ conversationId, messageId, content }) {
      return runCommand(bin, replyArgs({ conversationId, messageId }), { stdin: content })
    },
    authStatus() {
      return runCommand(bin, statusArgs(), { timeoutMs: 30_000 })
    },
    getSelf() {
      return runCommand(bin, selfArgs(), { timeoutMs: 30_000 })
    },
    spawnListener() {
      const child = spawn(bin, listenArgs(), { stdio: ['ignore', 'pipe', 'pipe'] })
      return child
    },
  }
}
