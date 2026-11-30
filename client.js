/**
 * dsh-notify —— Client 半（浏览器 bundle）。
 *
 * 订阅 Host 的同源事件流 `api/dsh-notify/events`（SSE），收到的每条消息弹一条
 * Web Notification；点击通知会聚焦窗口并用 `uiWorkspace.openSession(sessionId)`
 * 跳回对应会话。
 *
 * 为什么用页面通知而不是继续用 osascript：系统命令发出的通知没有点击回调，
 * 点它只会激活宿主应用。页面通知的 `onclick` 是真实回调，才能做会话跳转。
 *
 * 只有拿到通知权限才连事件流：连不上或没权限时，Host 侧看不到订阅者，会自动
 * 退回 osascript / notify-send，通知不会丢。
 *
 * 弹之前先看 `document.hasFocus()`：焦点已经在 DSH 上说明用户就在看，不再打扰。
 * 焦点只有页面知道，所以这个判断只能放在 Client 半，Host 侧不做猜测。
 */
window.__ModuleLoader__.load({
  id: '@sidleo3/dsh-notify',
  factory() {
    /** SSE 路由（文档相对路径，勿加前导 /，否则子路径部署会 404）。 */
    const STREAM_PATH = 'api/dsh-notify/events'
    /** 断线重连间隔。 */
    const RETRY_MS = 3000

    /** 当前环境是否允许弹通知。 */
    function granted() {
      return typeof Notification === 'function' && Notification.permission === 'granted'
    }

    function apply(ctx) {
      ctx.effect(() => {
        let disposed = false
        let running = false
        let retryTimer
        let controller

        /** 弹一条通知；点击后聚焦窗口并跳到对应会话。 */
        const show = (message) => {
          if (!granted() || !message?.title) return
          // 焦点已经在 DSH 上：用户就在看，不再打扰。
          if (document.hasFocus()) return
          const body = [message.subtitle, message.body].filter(Boolean).join('\n')
          const notification = new Notification(message.title, { body })
          notification.onclick = () => {
            notification.close()
            try {
              window.focus()
            } catch {
              // 部分环境不允许脚本聚焦，忽略。
            }
            if (!message.sessionId) return
            try {
              ctx.get('uiWorkspace')?.openSession?.(message.sessionId)
            } catch {
              // 会话已归档或页面正在切换时跳转失败，不影响通知本身。
            }
          }
        }

        /** 读一条 SSE 连接直到断开。 */
        const read = async (signal) => {
          const response = await fetch(STREAM_PATH, {
            signal,
            headers: { accept: 'text/event-stream' },
          })
          if (!response.ok || !response.body) throw new Error(`stream ${response.status}`)
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) return
            buffer += decoder.decode(value, { stream: true })
            let cut = buffer.indexOf('\n\n')
            while (cut >= 0) {
              const frame = buffer.slice(0, cut)
              buffer = buffer.slice(cut + 2)
              const data = frame
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim())
                .join('\n')
              if (data) {
                try {
                  show(JSON.parse(data))
                } catch {
                  // 非 JSON 帧（心跳注释等）忽略。
                }
              }
              cut = buffer.indexOf('\n\n')
            }
          }
        }

        const connect = () => {
          if (disposed || running || !granted()) return
          running = true
          controller = new AbortController()
          read(controller.signal)
            .catch(() => {})
            .then(() => {
              running = false
              controller = undefined
              if (!disposed) retryTimer = setTimeout(connect, RETRY_MS)
            })
        }

        /**
         * 浏览器只允许在用户手势里申请权限；Electron 已默认放行，正常走不到
         * 申请分支。授权后立刻补连，不必等下一次手势。
         */
        const ask = () => {
          if (typeof Notification !== 'function' || Notification.permission !== 'default') {
            connect()
            return
          }
          Notification.requestPermission().then(connect, () => {})
        }

        document.addEventListener('pointerdown', ask)
        document.addEventListener('keydown', ask)
        connect()

        return () => {
          disposed = true
          document.removeEventListener('pointerdown', ask)
          document.removeEventListener('keydown', ask)
          clearTimeout(retryTimer)
          controller?.abort()
        }
      }, 'dsh-notify: page notifications')
    }

    return { apply }
  },
})
