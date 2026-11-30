import assert from 'node:assert/strict'
import test from 'node:test'

import { appleScriptString, apply, clip, commandFor, finalAnswerText } from '../index.js'

test('clip 压成一行并截断', () => {
  assert.equal(clip('  第一行\n第二行\t ', 20), '第一行 第二行')
  assert.equal(clip('一二三四五六', 4), '一二三…')
  assert.equal(clip(undefined, 4), '')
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
  return { ctx, handlers, prepends, route: (path) => routes.get(path) }
}

test('两个 waterfall 用 prepend 注册，免得被浏览器转发的监听器挡在后面', () => {
  const { ctx, prepends } = fakeContext()
  apply(ctx)
  assert.equal(prepends.get('user-questions/request'), true)
  assert.equal(prepends.get('approval/request'), true)
})

test('页面订阅后通知以 SSE 帧推送，带会话 ID', () => {
  const { ctx, handlers, route } = fakeContext()
  apply(ctx)
  const stream = route('/api/dsh-notify/events')
  assert.ok(stream, '应注册事件流路由')

  const writes = []
  const res = { writeHead() {}, write: (chunk) => writes.push(chunk), end() {}, on() {} }
  stream.handler({ headers: {}, on() {} }, res)
  assert.deepEqual(writes, [': connected\n\n'])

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

  const frame = writes.find((chunk) => chunk.startsWith('data: '))
  assert.ok(frame, '应推送一帧 data')
  const payload = JSON.parse(frame.slice('data: '.length))
  assert.equal(payload.title, '会话完成')
  assert.equal(payload.subtitle, '通知插件')
  assert.equal(payload.body, '改完了')
  assert.equal(payload.sessionId, 'session-1')
})

test('子代理会话和用户主动停止不推送', () => {
  const { ctx, handlers, route } = fakeContext()
  apply(ctx)
  const writes = []
  const res = { writeHead() {}, write: (chunk) => writes.push(chunk), end() {}, on() {} }
  route('/api/dsh-notify/events').handler({ headers: {}, on() {} }, res)
  writes.length = 0

  const session = { id: 's', header: { origin: 'subagent' }, surface: { nodes: [] } }
  handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  handlers.get('session/event')(
    { id: 's2', header: {}, surface: { nodes: [] } },
    { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  )
  assert.deepEqual(writes, [])
})
