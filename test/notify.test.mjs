import assert from 'node:assert/strict'
import test from 'node:test'

import {
  acceptKey,
  appleScriptString,
  apply,
  clip,
  commandFor,
  encodeFrame,
  finalAnswerText,
  handshakeResponse,
} from '../index.js'

/** 解一个服务端帧（不带掩码），测试里只关心文本帧与长度。 */
function decodeFrame(buffer) {
  const opcode = buffer[0] & 0x0f
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    length = buffer.readUInt16BE(2)
    offset = 4
  }
  return { opcode, text: buffer.subarray(offset, offset + length).toString('utf8') }
}

test('clip 压成一行并截断', () => {
  assert.equal(clip('  第一行\n第二行\t ', 20), '第一行 第二行')
  assert.equal(clip('一二三四五六', 4), '一二三…')
  assert.equal(clip(undefined, 4), '')
})

test('acceptKey 按 RFC 6455 示例算握手校验值', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  assert.match(handshakeResponse('dGhlIHNhbXBsZSBub25jZQ=='), /^HTTP\/1\.1 101 Switching Protocols\r\n/)
})

test('encodeFrame 短正文用 7 位长度，长正文用 16 位长度', () => {
  const short = encodeFrame('hi')
  assert.deepEqual([...short.subarray(0, 2)], [0x81, 2])
  assert.equal(decodeFrame(short).text, 'hi')

  const text = '会'.repeat(60)
  const long = encodeFrame(text)
  assert.deepEqual([...long.subarray(0, 2)], [0x81, 126])
  assert.equal(decodeFrame(long).text, text)

  assert.equal(decodeFrame(encodeFrame('', 0x9)).opcode, 0x9)
})

test('appleScriptString 转义反斜杠与双引号', () => {
  assert.equal(appleScriptString('a"b\\c'), 'a\\"b\\\\c')
  assert.equal(appleScriptString('换行\n也照原样'), '换行\n也照原样')
})

test('commandFor 在 macOS 上生成 osascript 调用', { skip: process.platform !== 'darwin' }, () => {
  const command = commandFor({ title: '会话完成', subtitle: '插件开发', body: '已改完 3 个文件' })
  assert.equal(command.file, '/usr/bin/osascript')
  assert.deepEqual(command.args.slice(0, 1), ['-e'])
  const script = command.args[1]
  assert.match(script, /^display notification "已改完 3 个文件"/)
  assert.match(script, / with title "会话完成"/)
  assert.match(script, / subtitle "插件开发"/)
  assert.match(script, / sound name "Glass"$/)
})

test('commandFor 无副标题时省略 subtitle', { skip: process.platform !== 'darwin' }, () => {
  const script = commandFor({ title: '会话完成', body: '等待你的下一步' }).args[1]
  assert.ok(!script.includes('subtitle'))
})

test('finalAnswerText 取最后一条 assistant 消息的正文', () => {
  const events = {
    1: { type: 'user/message', data: {} },
    2: {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '早先的回答' }] } },
    },
    3: { type: 'tool/result', data: {} },
    4: {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '思考' },
            { type: 'text', text: '第一段' },
            { type: 'text', text: '第二段' },
          ],
        },
      },
    },
  }
  const session = {
    surface: { nodes: [1, 2, 3, 4] },
    eventAt: (seq) => events[seq],
  }
  assert.equal(finalAnswerText(session), '第一段 第二段')
})

test('finalAnswerText 遇到无正文的消息返回空串', () => {
  const session = {
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } }),
  }
  assert.equal(finalAnswerText(session), '')
})

test('finalAnswerText 容忍没有会话', () => {
  assert.equal(finalAnswerText(undefined), '')
})

/** 只带本插件用到的成员的假 Context。 */
function fakeContext() {
  const handlers = new Map()
  const prepends = new Map()
  const routes = new Map()
  const upgrades = new Map()
  const ctx = {
    on(name, handler, options) {
      handlers.set(name, handler)
      prepends.set(name, options === true)
      return () => {}
    },
    get(name) {
      if (name === 'webServer') {
        return {
          register(candidate) {
            routes.set(candidate.path, candidate)
            return () => {}
          },
          registerUpgrade(candidate) {
            upgrades.set(candidate.path, candidate)
            return () => {}
          },
        }
      }
      if (name === 'sessionTitle') return { get: () => ({ title: '通知插件' }) }
      return undefined
    },
    effect(run) {
      return run()
    },
    logger: { warn() {} },
  }
  return {
    ctx,
    handlers,
    prepends,
    route: (path) => routes.get(path),
    upgrade: (path) => upgrades.get(path),
  }
}

test('两个 waterfall 用 prepend 注册，免得被浏览器转发的监听器挡在后面', () => {
  const { ctx, prepends } = fakeContext()
  apply(ctx)
  assert.equal(prepends.get('user-questions/request'), true)
  assert.equal(prepends.get('approval/request'), true)
})

test('页面握手订阅后通知以 WebSocket 文本帧推送，带会话 ID', () => {
  const { ctx, handlers, upgrade } = fakeContext()
  apply(ctx)
  const channel = upgrade('/api/dsh-notify/socket')
  assert.ok(channel, '应注册 WebSocket 升级路由')

  const writes = []
  const socket = {
    write: (chunk) => writes.push(chunk),
    on() {},
    end() {},
    setNoDelay() {},
    destroy() {
      throw new Error('不该被销毁')
    },
  }
  channel.handler({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'WebSocket' } }, socket)
  assert.match(writes[0], /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  writes.length = 0

  const session = {
    id: 'session-1',
    header: { cwd: '/tmp/项目' },
    surface: { nodes: [1] },
    eventAt: () => ({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '改完了' }] } },
    }),
  }
  handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

  assert.equal(writes.length, 1)
  const frame = decodeFrame(writes[0])
  assert.equal(frame.opcode, 0x1)
  const payload = JSON.parse(frame.text)
  assert.equal(payload.title, '会话完成')
  assert.equal(payload.subtitle, '通知插件')
  assert.equal(payload.body, '改完了')
  assert.equal(payload.sessionId, 'session-1')
})

test('子代理会话和用户主动停止不推送', () => {
  const { ctx, handlers, upgrade } = fakeContext()
  apply(ctx)
  const writes = []
  const socket = { write: (chunk) => writes.push(chunk), on() {}, end() {}, setNoDelay() {}, destroy() {} }
  upgrade('/api/dsh-notify/socket').handler(
    { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'websocket' } },
    socket,
  )
  writes.length = 0

  const session = { id: 's', header: { origin: 'subagent' }, surface: { nodes: [] } }
  handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  handlers.get('session/event')(
    { id: 's2', header: {}, surface: { nodes: [] } },
    { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  )
  assert.deepEqual(writes, [])
})

test('非 WebSocket 握手直接断开，自检路由报告订阅数', () => {
  const { ctx, route, upgrade } = fakeContext()
  apply(ctx)

  let destroyed = false
  upgrade('/api/dsh-notify/socket').handler(
    { headers: {} },
    { destroy: () => { destroyed = true }, on() {}, write() {}, end() {}, setNoDelay() {} },
  )
  assert.equal(destroyed, true, '缺握手头应断开连接')

  const writes = []
  const res = { writeHead() {}, end: (chunk) => writes.push(chunk) }
  route('/api/dsh-notify/status').handler({}, res)
  assert.deepEqual(JSON.parse(writes[0]), { pages: 0 })
})
