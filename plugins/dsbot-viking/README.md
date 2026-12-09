# DS Bot 项目记忆（OpenViking 二开试点）

试点的一份插件配置服务一个项目组，用一个 OpenViking `account`；每个固定项目的 Bot 用自己的普通 `user` 与 User Key。A、B 的前端即使共用工作目录，也不会因此共用连接。默认召回和主动检索只访问本 Bot 的私有记忆、本项目的共享资源和项目组规范。只有宿主确认会话归属、Bot 有绑定且 Key 匹配普通用户身份时，插件才读写数据。

- 按 DS Bot 原生插件挂载接口取得会话所有者；使用真实 Bot ID，不猜 Bot 名称、会话 ID、工作目录或模型参数。当前版只支持 Bot 固定归属一个项目；子 Agent 不继承。
- 私聊原文的自动采集需逐 Bot 显式打开。复用官方 Apache-2.0 插件的纯文本解码、批量入库和离线队列；丢弃工具结果、图片、注入上下文和推理。离线待发数据仍包含采集正文，保存在 profile 下 `dsbot-viking-state-v1` 的私有队列中。长期记忆由 OpenViking 异步提取。数量达到 12 条后的 turn/end 或会话压缩、结束时申请提交。Key 或身份核验失败发生在入队前，不承诺离线完整备份或恰好一次发送。
- **同群可能混有多个项目。宿主模式不自动归档整群或后台任务。** 群内使用 `search`、`read` 查资料；对确认的接口、验收结论可显式 `publish` 到当前项目，对可保留的经验可显式 `remember`。自动召回只用能辨别为直接用户输入的正文，不把完整群转发当查询。
- **自动召回只在 Bot 的主私聊发生**：由宿主归属判定（该会话确属本 Bot 的私聊，且不在群或任务会话里），与自动采集同源。群、任务会话里即使正文被标成 `user`，也不触发召回；这些会话用显式 `search`/`read` 取资料，显式工具的授权不变。
- 组级规范只读；项目 Markdown 写入需显式开启，并受 OpenViking ACL 约束。没有管理、删除、下载、执行 Live Context 或通用 MCP 代理。历史工具只查当前 OpenViking 会话；不会复用原版存量会话 ID，也没有历史迁移。

## 自动开户与密钥绑定

支持 OpenViking 区块的 DS Bot 客户端可在本机打开「设置 → 团队 → Bot」，选中 Bot 后核对项目和用户名，再点击「创建并绑定」。页面显示单个 Bot 的绑定状态，Key 直接保存在宿主凭据存储。使用旧版客户端时，可以在主 Bot 私聊调用 `dsbot_viking_provision`。

- **目标只有一个来源**：每个 Bot 用哪个 OpenViking `user`、把 key 存进哪个凭据引用，都直接取自运行时同一份、已通过 `buildRouter` 校验的 `bots` 绑定。`provision` 只写 `enabled`、管理引用 `credential`，以及可选的 `bots`（非空的 Bot ID 列表；省略表示覆盖全部已绑定 Bot）。这样不会再出现「配置里写的是 A、provision 里写的是 B」导致开户成功却没绑上的情况；管理引用与任何运行时 Bot 引用重合——包括本次没被 `bots` 选中的 Bot——都会在激活期直接报错；`bots` 传空数组按配置错误处理。
- **入口与授权**：开户要求显式开启 `provision.enabled`，并由本机可写的 Bot 设置或主 Bot 的主私聊发起。设置入口要求项目与服务器配置一致，一次处理一个 Bot。私聊工具由宿主校验 `isMain` 和会话归属，`confirm: "bind"` 确认本次调用，`action: "status"` 只读。
- **管理引用按需解析**：一轮里如果所有 Bot 都已绑定且核验通过，就完全不解析管理凭据；只有确实要新建用户时才解析一次。
- **空槽确认**：开户和每次写入前，必须同时满足 `resolve()` 无返回值，且 `describe()` 明确返回 `configured: false` 和 `writable: true`。读取失败、状态不明或槽位已配置时停止该 Bot 的开户或写入。
- **已绑定**：用 `/health` 核验 `account`、`user`、`role=user`。通过 → `reused`；身份不符 → `conflict`，**保留槽里现值**；服务器不可达 → `verification-unavailable`，同样不动现值。都不创建、不覆盖、不发管理请求。
- **未绑定**：创建普通用户。同名用户已存在时返回 `needs-manual-binding`，由管理员在凭据存储中绑定该用户的 Key，再用 `status` 复验。新 Key 先过 `/health` 再写。写前和重试前如能读取到其他 Key，就保留现值并报告 `conflict`。写入结果要经过重新解析和 `/health` 核验才报告 `created`，其余情况按实际结果报告 `conflict`、`stored-unverified` 或 `key-lost`。
- **并发边界**：同一插件实例会按槽位串行处理。DSH `0.2.2-rc.5` 的 `set(ref, value)` 是覆盖写，写前检查与写入是两个操作。跨进程或其他管理入口并发写同一个引用时，写入顺序决定最终值。开户期间请由本工具独占这些引用。
- **不提供轮换**：模型传入的 `confirm` 只表示"本次允许绑定"，不能当作吊销旧 key 的授权；旧 key 不可恢复时只报可处理状态，轮换由管理员走 OpenViking 已有用户的专用轮换入口。
- **并发与重复**：同一凭据槽的并发执行按顺序串行，第二次会看到第一次写入的绑定而报 `reused`，不会重复注册。
- **密钥去向**：返回的 User Key 只经宿主 `ctx.credentials.set(ref, value)` 落库；报告只有 `botId / user / credential / status` 四列，日志、聊天、工具结果都不含 key。

## 打包预检与本地基线

```sh
npm test
cache=$(mktemp -d "${TMPDIR:-/tmp}/dsbot-viking-npm.XXXXXX")
npm --cache "$cache" pack --dry-run --ignore-scripts
```

上面的独立缓存也适用于默认 npm 缓存不可写的环境。测试核对发布入口、patch、语言文件、图标、许可证、相对模块引用和上游文件 SHA-256，并检查示例使用凭据引用名和 `.invalid` 端点。

从插件源码目录运行以下 macOS 宿主冒烟。命令从已安装的 DS Bot 加载 DSH peers，使用空的临时 profile 目录。

```sh
app='/Applications/DS Bot.app/Contents'
DSH_INSTALL_DIR="$app/Resources/app.asar" \
  ELECTRON_RUN_AS_NODE=1 "$app/MacOS/DS Bot" test/host-smoke.cjs
```

## 已核实的宿主接口（DS Bot 0.4.9）

- `dsBotPlugins` 是 ds-bot bundle 在运行期 `ctx.provide` 的真实 Cordis 服务（因此不出现在 host Service 目录里，属正常），提供 `registerPlugin`（即 `defineBotPlugin`）、`unregisterPlugin`、`listPlugins`、`getSlotActive`。
- `defineBotPlugin` 要求 `mount(host)`，且 `execution` 只接受 `trusted-worker`；`createPluginHost` 给出的 host 含 `ctx`、`rt`、`registerTool`、`addSystemPrompt`、`pluginDataDir(botId)` 等。
- `host.rt` 提供本插件依赖的 `selfOf`、`chatOf`、`groupOwners`、`taskOwners`、`redactSecrets`、`redactGroupVault(sessionId, value, options)`、`groupVaultUnavailable()`。
- 桌面端由 DSH 的 `profileContext.dir` 提供待重试消息的目录位置，CLI 测试可使用 `DSH_PROFILE_DIR`。
- 事件签名对齐：`agent/pre-step`（waterfall，payload 带 `signal`）、`agent/created`（serial）、`session/event`（emit）、`session/flush`（parallel）。
- 已装 peer `@deepseek-ai/dsh-tools`、`dsh-llm`、`dsh-credentials` 均为 `0.2.2-rc.5`，落在声明的 `>=0.2.2-rc.5 <0.3.0-0` 内。

以上宿主接口来自桌面版 `app.asar` 静态核对和宿主冒烟。另用 DSH CLI 将本地包安装到临时 profile，并用该包联调独立 OpenViking `v0.5.8` 实例。两把临时普通 User Key 分别通过身份核验，同项目的两个测试 Bot 均可检索项目资料并读取组级规范，只有对应 Bot 能读取自己预置的私有记忆和私聊历史。未授权目录读取和组级规范写入均返回 HTTP 403。模型和向量服务使用测试替身，会话归属由测试宿主提供。实际桌面群内的挂载和长期记忆模型自动提取仍需验证。

## 运行和验收

示例见 [pilot.json](examples/pilot.json)。它只接受凭据**引用名**，由 DSH Host 的 `credentials.resolve()` 解析；不要把内容填进配置、工作区、环境样例或聊天。服务端需要 API Key 模式，认证后的 `/health` 需返回 `auth_mode`、`account_id`、`user_id` 和 `role`；没有这些字段会停用读写，未对未知线上版本做兼容猜测。非 loopback 端点需要 HTTPS。

1. 在独立测试 profile 和测试 account 使用两个普通 User Key。同项目的两个 Bot 填各自的 `user` 和 `credential`，使用相同的 `projectId` 和 `projectRoot`。两个项目的试点使用各自的项目目录。另配一份组级目录。在测试 account 启用 `acl.enabled`。在 `v0.5.8` 上先创建目录，调用 `POST /api/v1/content/ensure_directory_index` 并等待完成，再通过 `PUT /api/v1/acl` 将各项目目录和组级目录设为 `restricted`。设置后用 `GET /api/v1/acl` 核对实际模式。各项目成员有本项目 `read`，需要发布资料时再授予 `write`；组级目录给两边 `read`。用普通 Key 直接验证各自目录和组级规范可读、无权目录读取和组级规范写入均返回 403。插件按宿主绑定限制查询范围，ACL 限制服务端访问。群消息仍遵循 DS Bot 的群可见性规则。[OpenViking ACL 配置说明](https://docs.openviking.ai/en/getting-started/21-access-control)
2. 在独立测试环境安装本地包。离线 DSH CLI 支持 `dsh plugin --profile <测试 profile> add <候选包绝对路径>`。将示例配置应用到 `dsbot-viking` 条目，再将 `enabled` 设为 `true` 并确认 `dsbot-viking-memory` 已挂载。测试 profile 使用这一个 OpenViking 接入，避免官方原版的代理与钩子同时处理试点会话。
3. 先保持 `capture` 和 `publish` 为 `false` 进行只读验收。检查 A、B 的 Bot 能找到各自资料和共同规范，插件不会向后端请求跨项目路径。再用无敏感内容的新私聊开启采集，等待提交及服务端提取完成，从新会话验证 A/B 召回各自的测试约定。同一项目的同事通过项目资源读取已发布约定。最后测试错配 Key、未绑定会话和指定其他会话的历史查询。
4. 仅使用离线模拟数据时，可用 `ownerMode: "pilot-sessions"` 并在每个 Bot 配置 `sessionIds` 明确列出可信测试会话。该模式没有宿主的密钥脱敏和会话归属跟踪，仅用于离线验证。
5. 回退时通过插件管理入口停用二开，再恢复测试 profile 原有插件设置。OpenViking 已写入的数据需要单独管理。真实服务和桌面端验收通过后，再决定何时停用 DS Bot 原生长期记忆。

本原型的开发目标为 DS Bot `0.4.9` / DSH `0.2.2-rc.5` 和 OpenViking `v0.5.8`。试点安装和测试账号位于隔离环境。二开所用上游模块见 [NOTICE.md](NOTICE.md)。
