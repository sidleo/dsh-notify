/**
 * dsh-notify —— Host 半：把「一轮对话结束」和「等你回话」转成系统通知。
 *
 * 三处信号：
 * - `session/event` 中 type 为 `turn/end` 的持久事件 —— 一轮对话结束（完成 / 出错 / 中止）；
 * - `user-questions/request` —— 模型要求你回答或确认（`ask_user_question` 工具）；
 * - `approval/request` —— 工具调用等你授权。
 *
 * 两个 waterfall 必须 `prepend` 注册：Web 组合里 `@deepseek-ai/dsh-api-remotes`
 * 也监听这两个事件，它把请求转给浏览器并等待回答，即「认领」整条 waterfall；
 * 排在它后面就永远收不到请求。前置注册、通知完再 `next()` 交回，两者互不影响。
 *
 * 两条投递通道，按「有没有页面订阅」选一条：
 * - 有页面订阅 WebSocket `/api/dsh-notify/socket` → 推给页面，由 Client 半弹
 *   Web Notification，**可点击跳回对应会话**；
 * - 没有页面（纯 Host / 窗口已关）→ 退回系统命令：macOS 走 osascript，Linux 走
 *   notify-send。这两种系统通知不可点击。
 *
 * 为什么是 WebSocket 而不是 SSE：桌面端页面跑在 `dsh-app://app/` 下，同源相对路径
 * 落到 app 协议上（404），跨源 http 请求又被 CORS 拦掉；只有 WebSocket 经桌面端
 * 附加凭证后能直达 Host。页面侧用 `connection.openWebSocket()` 打开即可。
 *
 * 子代理会话（`origin === 'subagent'`）不通知：它们的结束不代表你要动手。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

/** Cordis 函数插件名（与 cordis.patch.yml 的 id 一致）。 */
export const name = 'dsh-notify'

/** 浏览器订阅通道；Client 半用同一路径调 `connection.openWebSocket()`。 */
const SOCKET_PATH = '/api/dsh-notify/socket'
/** 只读自检路由：返回已订阅页面数。匿名可读，方便装机自检。 */
const STATUS_PATH = '/api/dsh-notify/status'
/** RFC 6455 握手固定 GUID。 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** 通知正文最大字符数。 */
const MAX_BODY = 140
/** 通知副标题（会话标题）最大字符数。 */
const MAX_SUBTITLE = 60
/** macOS 通知提示音（仅系统命令通道）。 */
const SOUND = 'Glass'
/** osascript / notify-send 的单次调用上限，防止残留子进程。 */
const COMMAND_TIMEOUT_MS = 5000
/** 心跳间隔：长时间没有事件时保住连接，也顺手清理死连接。 */
const HEARTBEAT_MS = 20_000

/** 结束原因 → 通知标题；`forked` 不在表内，分叉不算一次对话结束。 */
const TURN_TITLES = {
  completed: '会话完成',
  error: '会话出错',
  aborted: '会话已中止',
  blocked: '会话被拦截',
  'max-tokens': '会话达到长度上限',
  interrupted: '会话被中断',
}

/** 压成一行并截断。 */
export function clip(text, max) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** WebSocket 握手的 `Sec-WebSocket-Accept`：base64(sha1(key + GUID))。 */
export function acceptKey(key) {
  return createHash('sha1')
    .update(`${key}${WS_GUID}`)
    .digest('base64')
}

/** 101 响应报文，写完即进入帧交换。 */
export function handshakeResponse(key) {
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n')
}

/**
 * 编一个服务端帧（RFC 6455 规定服务端不加掩码）。
 * 只在 126 字节以下与 16 位长度两个分支：通知正文被 clip 限长，帧不会更长。
 * @param {string} text 正文；心跳用空串
 * @param {number} opcode 1=文本帧（默认），9=ping
 */
export function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8')
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([head, payload])
}

/** AppleScript 字符串字面量的转义：反斜杠与双引号。 */
export function appleScriptString(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 组装一次系统通知命令（页面订阅不存在时的退路）。
 * @returns {{file: string, args: string[]} | undefined} 当前平台没有通知通道时为 undefined
 */
export function commandFor({ title, subtitle, body }) {
  if (process.platform === 'darwin') {
    const parts = [
      `display notification "${appleScriptString(body)}"`,
      `with title "${appleScriptString(title)}"`,
    ]
    if (subtitle) parts.push(`subtitle "${appleScriptString(subtitle)}"`)
    parts.push(`sound name "${SOUND}"`)
    return { file: '/usr/bin/osascript', args: ['-e', parts.join(' ')] }
  }
  if (process.platform === 'linux') {
    const text = subtitle ? `${subtitle}\n${body}` : body
    return { file: 'notify-send', args: ['-a', 'DeepSeek Harness', title, text] }
  }
  return undefined
}

/** 会话最后一条 assistant 消息的文字部分，用来在通知里预览它说了什么。 */
export function finalAnswerText(session) {
  const nodes = session?.surface?.nodes ?? []
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type !== 'assistant/message') continue
    const blocks = event.data?.message?.content
    if (!Array.isArray(blocks)) return ''
    return blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join(' ')
  }
  return ''
}

/** `{ en, zh, … }` 形式的展示文案，优先中文。 */
function pickLocalized(display) {
  if (!display || typeof display !== 'object') return undefined
  return display.zh ?? display.en ?? Object.values(display)[0]
}

export function apply(ctx) {
  /** 已订阅的页面 socket。非空时通知走页面，系统命令只做退路。 */
  const pages = new Set()

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // 日志失败不影响通知本身。
    }
  }

  /** 把一条通知写给所有已订阅页面。 */
  const push = (message) => {
    const frame = encodeFrame(JSON.stringify(message))
    for (const socket of pages) {
      try {
        socket.write(frame)
      } catch {
        pages.delete(socket)
      }
    }
  }

  const send = (message) => {
    if (pages.size > 0) {
      push(message)
      return
    }
    const command = commandFor(message)
    if (!command) return
    execFile(command.file, command.args, { timeout: COMMAND_TIMEOUT_MS }, (error) => {
      if (error) warn(`dsh-notify: 系统通知发送失败：${error.message}`)
    })
  }

  // ── 页面订阅通道（WebSocket）──────────────────────────────────────────
  //
  // 用 ctx.inject 等 webServer 就绪再注册，别用 ctx.get 直接取：启动早期服务还没
  // 提供，`ctx.get('webServer')` 会返回 undefined，整段注册被静默跳过——插件看着
  // 还是 active，但页面永远连不上（重启 DSH 后才复现）。纯 Host 部署没有 webServer，
  // 这个回调不会跑，只剩系统命令通道。
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    // 旧版本 webServer 没有升级路由 API，只能退回系统命令通道。
    if (typeof webServer.registerUpgrade !== 'function') return
    /** 握手成功后把 socket 收进订阅集；此后只由 Host 单向推送。 */
    const upgrade = (req, socket) => {
      const key = req.headers['sec-websocket-key']
      if (typeof key !== 'string' || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
        socket.destroy()
        return
      }
      socket.write(handshakeResponse(key))
      socket.setNoDelay?.(true)
      pages.add(socket)
      socket.on('close', () => pages.delete(socket))
      socket.on('error', () => pages.delete(socket))
      // 页面不发业务帧；只认关闭帧（0x8），其余丢弃，免得接收缓冲区堆积。
      socket.on('data', (chunk) => {
        if ((chunk[0] & 0x0f) === 0x8) socket.end()
      })
    }

    /** 只读自检：有没有页面订阅（0 = 正在走系统命令通道，通知不可点击）。 */
    const status = (_req, res) => {
      const text = JSON.stringify({ pages: pages.size })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(text),
      })
      res.end(text)
    }

    webCtx.effect(() => {
      const disposeUpgrade = webServer.registerUpgrade({ path: SOCKET_PATH, handler: upgrade })
      const disposeStatus = webServer.register({
        kind: 'exact',
        path: STATUS_PATH,
        handler: status,
        auth: 'anonymous',
      })
      const heartbeat = setInterval(() => {
        for (const socket of pages) {
          try {
            socket.write(encodeFrame('', 0x9))
          } catch {
            pages.delete(socket)
          }
        }
      }, HEARTBEAT_MS)
      heartbeat.unref?.()
      return () => {
        disposeUpgrade()
        disposeStatus()
        clearInterval(heartbeat)
        for (const socket of pages) {
          try {
            socket.end()
          } catch {
            // 已断开。
          }
        }
        pages.clear()
      }
    }, 'dsh-notify: page notification channel')
  })

  // ── 触发点 ───────────────────────────────────────────────────────────

  /** 会话标题；标题还没生成时退回工作目录名。 */
  const titleOf = (session) => {
    try {
      const title = ctx.get('sessionTitle')?.get(session)?.title
      if (title) return clip(title, MAX_SUBTITLE)
    } catch {
      // 标题服务不可用时退回目录名。
    }
    const cwd = session?.header?.cwd
    return cwd ? clip(basename(cwd), MAX_SUBTITLE) : undefined
  }

  const sessionOf = (agent) => {
    if (!agent?.id) return undefined
    try {
      return ctx.get('sessions')?.get(agent.id)
    } catch {
      return undefined
    }
  }

  /** 通知失败只记日志：观察者不能把异常抛回会话循环。 */
  const guard = (label, run) => {
    try {
      run()
    } catch (error) {
      warn(`dsh-notify: ${label}通知失败：${error?.message ?? error}`)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    guard('会话结束', () => {
      if (session?.header?.origin === 'subagent') return
      const reason = event.data?.reason ?? { kind: 'completed' }
      const title = TURN_TITLES[reason.kind]
      if (!title) return
      // 用户自己点的停止不需要再通知。
      if (reason.kind === 'aborted' && reason.reason?.kind === 'user') return
      const body =
        reason.kind === 'error'
          ? clip(reason.error?.message ?? '模型请求失败', MAX_BODY)
          : clip(finalAnswerText(session), MAX_BODY) || '等待你的下一步'
      send({ title, subtitle: titleOf(session), body, sessionId: session?.id })
    })
  })

  ctx.on(
    'user-questions/request',
    (request, next) => {
      guard('用户提问', () => {
        const question = request?.questions?.[0]
        if (!question) return
        send({
          title: '需要你的回答',
          subtitle: titleOf(sessionOf(request.agent)),
          body: clip(question.question, MAX_BODY),
          sessionId: request?.agent?.id,
        })
      })
      return next()
    },
    true,
  )

  ctx.on(
    'approval/request',
    (request, next) => {
      guard('审批', () => {
        const text = pickLocalized(request?.displayReason) ?? request?.reason ?? request?.toolName
        send({
          title: '需要你的确认',
          subtitle: titleOf(sessionOf(request?.agent)) ?? request?.toolName,
          body: clip(text, MAX_BODY),
          sessionId: request?.agent?.id,
        })
      })
      return next()
    },
    true,
  )
}
