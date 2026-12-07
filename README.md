# SillyTavern-IM-Bridge-UI

SillyTavern UI 扩展，作为 [SillyTavern-IM-Bridge](https://github.com/lukakai/SillyTavern-IM-Bridge) server plugin 的前端控制面板和网页完整模式执行器。

> 完整项目交接文档：server plugin 仓库根目录的 `PROJECT_HANDOVER.md`

## 安装

1. 先按 server plugin 仓库 README 安装并启用 `st-im-bridge`。
2. 在 SillyTavern 网页中：Extensions → **Install Extension** → 粘贴：
   ```
   https://github.com/lukakai/SillyTavern-IM-Bridge-UI.git
   ```
3. 刷新 ST 网页 → 在「Extensions」抽屉中找到「IM Bridge」并展开。

> manifest 的 `auto_update: true` **只在 ST 容器/进程启动时**对 server plugin 生效，对放在 `data/<handle>/extensions/` 下的 UI 扩展并不会随浏览器刷新自动 git pull。如果需要拉新版本，参见 `PROJECT_HANDOVER.md` 坑点 1（手动 `git fetch + git reset --hard origin/main` + 浏览器 `Ctrl+Shift+R` 硬刷新）。

## 功能

- **个人 Bot**：填写 Telegram Bot Token、启停按钮、状态/Username/最新错误。
- **TG 绑定**：网页内点「生成绑定码」获取 6 位短码（5 分钟内 mm:ss 倒计时），用户在 Telegram 私聊 bot 发送 `/bind <code>` 即可把自己的 numeric ID 加入白名单。已绑定列表中每个用户带「解绑」按钮。
- **压缩配置**：调整 keepRecent / batchSize / timeoutMs / retryCount / retryDelayMs。
- **管理员视图**（admin 用户可见）：跨账号查看与启停他人 bot。
- **网页完整模式中继**：在当前浏览器中显式启用后，领取 Telegram 生成任务，切换到指定角色/会话并调用 SillyTavern 原生 `Generate()`。世界书、预设、Persona、Regex 和生成拦截器等均由网页前端按正常流程运行。
- **酒馆全局设置中继**：执行 Telegram `/api`、`/preset`、`/model` 和 `/settingsundo` 请求，复用 SillyTavern 官方前端命令；对于“双人成行”这类带网页控制面板的预设，还会同步面板顶部模型方案与当前分类布局。结果与网页全局设置一致并对所有聊天生效，只向 Telegram 返回配置名称、预设名、模型名和 prompt 开关，不返回 API 地址、密钥或 Secret ID。

## 网页完整模式

> 中继 1.4.0 起支持 Telegram 停止生成，1.4.1 起记录「聊天改动属于本次任务」的归属证明：server plugin 与本扩展必须**一起更新**。仅更新 server 时，旧页面（< 1.4.1）会被拒绝执行网页生成（`WEB_RELAY_OUTDATED`，生成开始前即拒绝，不写入任何内容），需要更新并刷新中继页面；仅更新页面而 server 较旧时页面照常工作，只是服务器不会使用停止和归属证明。

1. server plugin 和本 UI 扩展都更新到支持 `/prompt web` 的版本。
2. 使用一个专用 Chromium/Chrome profile 打开并登录 SillyTavern。
3. Extensions → IM Bridge →「网页完整模式中继」→「在此浏览器启用网页中继」。
4. Telegram 发送 `/prompt`，看到中继在线后发送 `/prompt web`。

启用状态保存在这个浏览器 profile 的 `localStorage`，不会同步到其他浏览器。同一 profile 打开多个标签页时使用 Web Locks 只允许一个标签页执行任务。中继会自动切换当前角色和会话，所以不要在日常使用的浏览器配置中启用。首次配置应使用可见窗口完成登录；之后可以复用同一 profile 启动 headless Chromium。

**归属证明（1.4.1）**：任务开始时（页面已重新读取酒馆聊天后）记录聊天指纹；任务结束或失败后，只对**本次任务产生的消息**（发送：起点之后的消息；重新生成：被替换的回复起）在 `extra.imBridgeJob` 写入任务 id、保存聊天，再把起点指纹、最终指纹和归属区起点上报。没有产生任何消息时不会保存，因此失败的空任务不会覆盖别处的写入。指纹基于酒馆实际保存的角色、名字、正文和日期，与服务器 `chat-reconcile.ts` 的算法逐字一致，修改任一边都必须同步。

**结果只取自本次任务（1.4.2）**：上报结果时只在「本次任务产生的消息」里找回复；ST 留下空消息或没有回复时上报「无回复」，不再向前寻找最近一条非空角色消息（那会是上一轮的回复）。重新生成时，如果 ST 没有改动原回复（同一个消息对象、内容不变），归属区为空，按「无变化」处理，不会给原回复打任务标记。判断依据是位置与对象身份，不是文字比较。

**外部设置变更自动同步（1.4.4）**：中继页面会上报当前加载的酒馆配置指纹（连接配置、模型、预设、提示词开关与正则）；若你在日常浏览器修改了酒馆全局配置，下次从 Telegram 发起网页生成或查看 `/api`、`/preset`、`/model` 前会自动先刷新中继页面，避免使用旧 API 或反向覆盖新配置。

**实时流式预览（1.4.3）**：网页生成期间复用约每 2 秒一次的心跳上报本次归属区最新回复内容（含思考阶段），服务端串行推送给 Telegram `StreamRenderer` 展示实时流式输出，无需额外建立连接。

**停止与结算（1.4.0）**：生成期间页面每约 2 秒向服务器发送心跳，服务器通过心跳响应下发停止请求；页面调用 SillyTavern 上下文的 `stopGeneration()`（不可用时点击 `#mes_stop`），等 ST 真正空闲、保存聊天后才上报 `cancelled`（若停止到达时已生成完毕，则正常上报 `complete`，由服务器按「回复已保存」处理）。正常完成时页面会先调用 ST 的保存，再附上最后一条回复的位置和哈希供服务器核对。页面无法确认停止时上报 `fail`（`settled:false`），服务器会把结果记为「无法确认」而不是回滚。页面不会在任务进行中领取第二个任务；每次任务结束都会清掉自己填入的未发送草稿。

每次领取生成任务后，中继会清空 SillyTavern 前端的世界书读取缓存。这样通过 Telegram `/worldbook` 保存的独立世界书内容会在下一次原生生成时重新读取，无需手动刷新页面。

全局设置任务只在页面空闲时执行；网页正在生成时会直接拒绝。每次修改前会在当前专用浏览器 profile 的 `localStorage` 保存一层完整状态（当前连接配置、预设、预设内模型方案、酒馆模型及 prompt 开关），供 `/settingsundo` 恢复。快照只保存在该 profile，不上传 GitHub，也不会经 Telegram 传输。连接设置当前没有绑定已保存 Connection Manager 配置时，为保证能完整恢复，中继会拒绝从 Telegram 切换连接配置。

中继只访问同源 `/api/plugins/st-im-bridge/web-relay/*` 路由，复用 SillyTavern 登录态与 CSRF Token，不保存 Telegram Token、Basic Auth 密码或模型密钥。

### Mac mini 无头运行

仓库的 `relay-runner/` 使用系统已安装的 Google Chrome，不会另外下载 Chromium。Basic Auth 密码优先从 macOS 钥匙串读取：

```sh
cd relay-runner
cp config.example.json config.json
nano config.json
npm install --omit=dev
security add-generic-password -U \
  -a '你的 Basic Auth 用户名' \
  -s 'SillyTavern IM Bridge Basic Auth' \
  -T /usr/bin/security \
  -w
node runner.mjs config.json
```

`security` 会安全提示输入密码，不必把密码写入命令历史或 `config.json`。运行器启动独立 Chrome profile，并在页面加载前启用中继。若酒馆还启用了用户账号登录，把 `headless` 暂时改为 `false`，在可见窗口完成一次登录后再切回 `true`。

### Telegram 远程控制无头浏览器

`/relay refresh` 可以直接让已经在线的中继页面刷新。要从 Telegram 启动、停止或重启 Mac mini 上的无头浏览器，还需要在 Mac mini 安装固定动作控制器；它只接受 `start`、`stop`、`restart`、`refresh` 和 `status`，不能执行任意命令。

先在 Mac mini 为控制器写入一个至少 24 位的随机 Token 到钥匙串（此 Token 不要提交到 Git）：

```sh
security add-generic-password -U \
  -a 'relay-control' \
  -s 'SillyTavern IM Bridge Relay Control' \
  -w
```

然后在 `relay-runner/config.json` 中保留 `controller` 配置，并安装控制器：

```sh
cd relay-runner
node configure-controller.mjs config.json
node install-controller.mjs config.json
```

控制器默认监听 `0.0.0.0:38712`，Tower 需要能通过内网访问 Mac mini 的这个端口。将相同 Token 作为 Tower 的 `RELAY_SUPERVISOR_TOKEN`，并设置 `RELAY_SUPERVISOR_URL=http://MAC-MINI-LAN-IP:38712` 后重启 SillyTavern。完成后 Telegram 可用：

```text
/relay status
/relay refresh
/relay start
/relay stop
/relay restart
```

### Unraid / Linux Docker 同机无头运行（推荐）

如果 SillyTavern 运行在 Unraid / Linux Docker 上，推荐将无头 Chromium 与 `supervisor.mjs` 作为同网桥伴生容器 `sillytavern-relay` 部署（直连 `http://sillytavern:8000/`，避免跨网段 VPN / NAT 抖动，且不依赖桌面端常开）：

- 构建目录：`relay-runner/Dockerfile`（复用 `ghcr.io/sillytavern/sillytavern:latest` 基础镜像并安装 Alpine `chromium`）。
- 守护入口：`node /opt/st-im-bridge-relay/supervisor.mjs`，内置进程自愈并兼容 `/v1/status` 与 `/v1/relay`（`start` / `stop` / `restart` / `refresh`），在 `sillytavern` 容器侧设置 `RELAY_SUPERVISOR_URL=http://sillytavern-relay:38712` 即可在 Telegram 直接使用 `/relay` 全部命令。

## 探测与降级

展开「IM Bridge」抽屉时，扩展会先 `GET /api/plugins/st-im-bridge/probe`：
- 返回 204 → 正常渲染主面板。
- 任何失败（404 / 网络错误 / 插件未启用）→ 渲染「IM Bridge 服务端插件未安装」提示页（含 `enableServerPlugins: true` 与 `git clone` 步骤），不抛异常、不影响其他扩展。

抽屉关闭时不发任何请求；`probe()` 仅在抽屉首次展开时跑一次。

## 数据流

写操作经 `api(method, path, body)` 工具函数：
1. 自动 `GET /csrf-token` 缓存 token。
2. 写请求带 `x-csrf-token` 头与 `credentials: same-origin`。
3. 收到 `403` 且响应含 `csrf` 字样 → 清缓存重试 1 次。
4. 错误统一通过 `toastr.error` 弹窗提示。

SSE 路由（`/messages/send-stream`、`/messages/redo-stream`、`/compress/run`）由 server 端推送 `started` / `delta` / `progress` / `done` / `error` 事件，UI 实时更新进度。
