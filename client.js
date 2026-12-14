/**
 * dsh-notify —— Client 半（浏览器 bundle）。
 *
 * 订阅 Host 的 `api/dsh-notify/socket`（WebSocket），收到的每条消息弹一条
 * Web Notification；点击通知会聚焦窗口并用 `uiWorkspace.openSession(sessionId)`
 * 跳回对应会话。
 *
 * 为什么用页面通知而不是继续用 osascript：系统命令发出的通知没有点击回调，
 * 点它只会激活宿主应用。页面通知的 `onclick` 是真实回调，才能做会话跳转。
 *
 * 为什么走 connection.openWebSocket 而不是 fetch：桌面端页面跑在 `dsh-app://app/`
 * 下，同源相对路径落到 app 协议上（404），跨源 http 请求又被 CORS 拦掉；只有
 * WebSocket 由 connection 服务带上真实 Host 地址与凭证，能直达 Host。
 *
 * 只有拿到通知权限才连通道：连不上或没权限时，Host 侧看不到订阅者，会自动
 * 退回 osascript / notify-send，通知不会丢。
 *
 * 弹之前先看 `document.hasFocus()`：焦点已经在 DSH 上说明用户就在看，不再打扰。
 * 焦点只有页面知道，所以这个判断只能放在 Client 半，Host 侧不做猜测。
 */
window.__ModuleLoader__.load({
  id: '@sidleo3/dsh-notify',
  factory() {
    /** 订阅通道（与 Host 半一致）。 */
    const SOCKET_PATH = '/api/dsh-notify/socket'
    /** 断线重连间隔。 */
    const RETRY_MS = 3000

    /** 当前环境是否允许弹通知。 */
    function granted() {
      return typeof Notification === 'function' && Notification.permission === 'granted'
    }

    function apply(ctx) {
      ctx.effect(() => {
        let disposed = false
        let socket
        let retryTimer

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

        /** 连上通道；connection 服务尚未注入时下一轮再试，断线由 close 触发重连。 */
        const connect = () => {
          if (disposed || socket || !granted()) return
          const open = ctx.get('connection')?.openWebSocket
          if (typeof open !== 'function') {
            retryTimer = setTimeout(connect, RETRY_MS)
            return
          }
          let current
          try {
            current = open(SOCKET_PATH)
          } catch {
            retryTimer = setTimeout(connect, RETRY_MS)
            return
          }
          socket = current
          current.addEventListener('message', (event) => {
            try {
              show(JSON.parse(event.data))
            } catch {
              // 非 JSON 帧（心跳等）忽略。
            }
          })
          current.addEventListener('close', () => {
            if (socket === current) socket = undefined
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
          try {
            socket?.close()
          } catch {
            // 已断开。
          }
        }
      }, 'dsh-notify: page notifications')
    }

    return { apply }
  },
})
