# dsh-notify 项目协作规范

本文件约束本目录（插件包根）内的改动。DSH 本体、profile 配置和本机环境不在范围内。

## 项目事实

- 一个 DSH bundle 包：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，`dsh.client` 声明浏览器半；包名 `@sidleo3/dsh-notify`。
- Host 半 `index.js` 监听三个 Host 事件，按「有没有页面订阅」选投递通道；Client 半 `client.js` 用 `window.__ModuleLoader__.load({ id, factory })` 加载，**模块 id 必须等于包名**。
- 页面通道是 **WebSocket**（路径 `/api/dsh-notify/socket`，`webServer.registerUpgrade` + 手写 RFC 6455 握手/帧），不是 HTTP/SSE：桌面端页面在 `dsh-app://app/` 下打开，同源相对路径落在 app 协议上（404），跨源 HTTP 被 CORS 拦掉，只有 WebSocket 能带凭证直达 Host。Client 半用 `ctx.get('connection').openWebSocket()` 打开，不要自己拼 URL。
- 取 Host 服务一律用 `ctx.inject(['webServer'], scope => …)`，**不要 `ctx.get('webServer')` 再用 `if (webServer)` 包住**：启动早期服务还没提供，`ctx.get` 返回 `undefined`，整段注册被静默跳过——插件仍显示 `fiberPhase: active`、日志无错，只是页面永远连不上，重启 DSH 才复现。`set_plugin` 关→开不暴露这个坑（那时服务早已就绪），要重启验证。
- `/api/dsh-notify/status` 注册成 `auth: 'anonymous'`，只为让本机 `curl` 自检可用；其余路由保持默认 `required`。
- 无运行时依赖，只用 `node:child_process` 调 osascript / notify-send。

## 修改边界

- 通知时机、文案、通道选择只改 `index.js`；页面通知与点击跳转只改 `client.js`。
- `user-questions/request` 与 `approval/request` 必须保持 `prepend` 注册（`ctx.on(name, fn, true)`）并 `return next()`：Web 组合里 `@deepseek-ai/dsh-api-remotes` 会认领整条 waterfall，排在它后面就收不到请求。
- 两条通道都要保留：删掉系统命令兜底，页面不在时没有通知；删掉页面通道，通知就不可点击。
- 焦点判断只在 Client 半做（`document.hasFocus()`）：Host 拿不到窗口焦点，不要在 Host 侧猜。
- `package.json` 的 `exports`、`files`、`dsh.client` 要一起改；`files` 漏文件会让打包后的 bundle 缺资源。
- 子代理会话（`session.header.origin === 'subagent'`）不通知，这是刻意取舍，不要顺手放开。

## 开发与验证

- 单元测试（在本目录执行）：`node --test "test/*.test.mjs"`。
- 装机：设置 → 插件 → 添加插件，或 `plugin_manager install_bundle` 传本目录绝对路径。
- Host 半改完要让模块重新 import：`set_plugin` 关→开。新增 `dsh.client` 声明时 `install_bundle` 只回 `already-installed`，需 `remove_bundle` + `install_bundle` 重新挂载。
- Client 半改完刷新页面（⌘R）加载新 bundle；由 client-hmr 拾取时可免刷新。
- 端到端验证：跑一轮对话到结束，收到通知后点击，应激活 DSH 并跳回该会话。
- 通道自检：`curl -s http://127.0.0.1:<DSH 端口>/api/dsh-notify/status`，返回 `{"pages":N}`，N>0 表示页面订阅在线（端口以运行中的 DSH Web 地址为准）。

## 代码风格

- 2 空格缩进、无分号、单引号，常量 `UPPER_SNAKE_CASE`。
- 注释写中文，解释「为什么」，尤其是 prepend、双通道这类反直觉点。
- 纯逻辑（转义、截断、命令组装、正文提取）做成可导出的顶层函数；副作用集中在 `apply` 内，用 `ctx.effect` 或 `ctx.on` 注册。

## 测试要求

- 用 `node:test` + `node:assert/strict`，文件放在 `test/*.test.mjs`。
- 新增或修改纯函数必须补用例；改事件映射时用假 Context 断言推送帧（参考 `页面握手订阅后通知以 WebSocket 文本帧推送，带会话 ID`）。
- **不要在测试里真正执行 osascript / notify-send**：会真的弹系统通知。命令只断言 `commandFor` 返回的 argv。
- 平台相关用例用 `{ skip: process.platform !== 'darwin' }`。

## 配置与操作边界

- 插件没有 Config schema；`cordis.patch.yml` 里的 `config: {}` 保持为空，加开关前先确认需求。
- 不引入运行时依赖；需要新能力优先用 Node 内置或系统命令。
- 不额外申请权限、不联网：通知只在本机进程内产生。
- 通知文案保持中文；改行为时同步更新 `locale/{zh,en}.json` 的标题与说明。

## 提交与发布

- 仓库 `sidleo/dsh-notify`（公开），主分支 `main`；没有 CI，提交前跑 `node --test "test/*.test.mjs"`。
- 提交信息写清改动目的即可，仓库未规定提交信息格式。
- 发 npm：改 `version` 后执行 `npm publish`。`publishConfig.access` 已设为 `public`，scoped 包不带它会发布失败。
- 账号要求写操作 2FA：在终端（TTY）里执行会打印浏览器验证地址，验证后自动继续；非交互环境直接报 `EOTP`，别用管道或后台跑发布。
- 发布前用 `npm pack --dry-run` 核对文件清单，确认没有本机路径、`.llm-wiki/`、测试附件等不该进包的内容。

## 交付自检

- [ ] `node --test "test/*.test.mjs"` 全过。
- [ ] 插件行 `include:dsh-notify` 为 `enabled: true` + `fiberPhase: active`。
- [ ] `/api/dsh-notify/status` 的 `pages` 与预期一致（页面开着应 ≥1）。
- [ ] 触发一次真实通知并点击，确认跳转到对应会话。
