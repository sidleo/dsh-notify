# dsh-notify

DSH 的会话通知插件：一轮对话结束、模型要求你回答、工具调用等你确认时弹系统通知，**点通知回到对应会话**。Host + Client 两端，无运行时依赖。

## 能做什么

| 时机 | 通知标题 | 正文 |
|------|----------|------|
| 一轮对话正常结束 | 会话完成 | 最后一条回答的正文预览（无正文时为「等待你的下一步」） |
| 一轮对话出错 | 会话出错 | 错误信息 |
| 一轮对话被中止 / 拦截 / 触发上限 | 会话已中止 / 会话被拦截 / 会话达到长度上限 | 回答预览 |
| 模型要求你回答（`ask_user_question`） | 需要你的回答 | 第一个问题 |
| 工具调用等你授权 | 需要你的确认 | 授权说明，其次原因，其次工具名 |

副标题统一是会话标题；标题还没生成时退回工作目录名。点通知会激活 DSH 窗口并切到该会话（`ctx.uiWorkspace.openSession`）。

不通知的情况：子代理会话（`session.header.origin === 'subagent'`）、你自己点的停止、会话分叉。

## 快速开始

前提：DSH 桌面端，或带 Web UI 的部署；插件装进当前 profile。

1. **安装**：设置 → 插件 → 添加插件 → 选本目录；或让 agent 调 `plugin_manager` 的 `install_bundle`，`target` 传本目录绝对路径。已发布版本也可直接按包名装：`target` 传 `@sidleo3/dsh-notify`。
2. **刷新窗口**（⌘R）：新的 client bundle 要由页面重新加载才会生效。之后不用再刷新。
3. **判断成功**：
   - 跑一轮对话到结束，收到「会话完成」通知，点击能跳回该会话；
   - `curl -s http://127.0.0.1:<DSH 端口>/api/dsh-notify/status` 返回 `{"pages":1}`。端口以运行中的 DSH Web 地址为准，每次启动可能不同；页面没开时 `pages` 为 0。

## 使用示例

让 Agent 跑一段长任务，切去别的应用干活。任务结束收到「会话完成」，正文是它最后的回答摘要；点通知，DSH 前置并直接切到那个会话，接着往下说。

模型中途要你拍板时通知标题是「需要你的回答」，工具等你授权时是「需要你的确认」，同样可点击。

## 两条投递通道

| 场景 | 通道 | 点击效果 |
|---|---|---|
| 页面在线（Desktop 窗口或浏览器标签页开着） | Host 经 WebSocket `/api/dsh-notify/socket` 推给页面，Client 半弹 Web Notification | 激活 DSH + 跳到该会话 |
| 页面不在（纯 Host、窗口已关） | 系统命令：macOS `osascript`（带 `Glass` 提示音）、Linux `notify-send` | 只能激活应用，不可点击跳转 |

页面是否在线由订阅连接决定，有订阅者就不走系统命令，所以不会重复弹。

订阅走 WebSocket 而不是 HTTP：桌面端页面在 `dsh-app://app/` 下打开，同源相对路径落到 app 协议上、
跨源 HTTP 请求被 CORS 拦掉，只有 WebSocket 能带凭证直达 Host（页面侧用 `connection.openWebSocket()`）。

## 项目结构

```
index.js             Host 半：事件监听、WebSocket 推送通道与自检路由、系统命令兜底
client.js            Client 半：Web Notification、权限申请、点击跳转
cordis.patch.yml     bundle patch：在 profile 插件树插入 dsh-notify 行
locale/{zh,en}.json  插件面板的标题与说明
icon.svg             插件图标
test/notify.test.mjs 单元测试（node:test）
```

## 配置

没有 Config schema，插件行 `config` 保持空。临时停用：设置 → 插件 → 系统通知。

## 开发与测试

```bash
# 工作目录：本项目根
node --test "test/*.test.mjs"
```

需要 `node --test` 支持 glob 展开（本机 Node v24 实测通过）。协作规则、改代码的边界与交付自检见 [AGENTS.md](AGENTS.md)。

## 常见问题

- **装完没反应**：刷新一次窗口；Host 半改过要 `set_plugin` 关→开让模块重新 import。
- **没弹通知**：先看 `/api/dsh-notify/status`。`pages` 为 0 表示页面没订阅、正在走系统命令通道；页面开着却为 0，说明 Client 半没加载（刷新窗口）。
- **点了没跳转**：系统命令通道的通知不可点击，只有页面通知能跳；已归档的会话也可能跳不过去。
- **用非 Desktop 浏览器打开**：首次需要授予通知权限，授权前由系统命令兜底。

## 已知边界

- 焦点在 DSH 上时不弹（页面通知判断 `document.hasFocus()`）。系统命令通道拿不到焦点信息，只在没有页面订阅时才走它。
- 多个页面同时开着（Desktop + 浏览器）时各判各的：聚焦的那个不弹，其余仍可能弹一条。
- 页面通知归属 DSH 本身，只能用系统默认提示音；`Glass` 是系统命令通道的参数。
- Windows 没有系统命令通道，页面通知照常可用。

## 许可证

MIT，见 [LICENSE](LICENSE)。
