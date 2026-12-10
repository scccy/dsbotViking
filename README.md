# dsbotViking

为 DS Bot 接入 OpenViking 项目记忆。一个项目组使用一个 OpenViking 账号，每个 Bot 用自己的普通用户与 User Key。组内 Bot 可以检索项目资料和共用规范，私聊记忆和会话历史按用户隔离。

- 主 Bot 可以为已配置的 Bot 创建普通用户并绑定 Key。插件通过 DSH 凭据库保存 Key，配置文件只保存引用名。
- 私聊支持按 Bot 开启自动采集。群聊和后台任务通过显式工具查询项目资料。
- 插件限制工具访问的 URI 范围，OpenViking ACL 控制服务端权限。

当前版本面向 DS Bot `0.4.9`、DSH `0.2.2-rc.5` 和 OpenViking `v0.5.8`。

打开 GitHub Release，复制 `local-dsbot-viking-*.tgz` 附件的下载链接，粘贴到 DS Bot 的「设置 → 插件 → 安装插件」。本机已有下载包时，也可以填写 `.tgz` 的完整路径。安装后按页面提示批准并启用插件。[GitHub Releases](https://github.com/scccy/dsbotViking/releases)

接着配置 OpenViking 服务和 Bot 绑定。DS Bot `0.4.9` 可通过主 Bot 私聊中的 `dsbot_viking_provision` 开户。Bot 设置页的 OpenViking 区块需要支持该区块的 DS Bot 宿主。[插件文档](plugins/dsbot-viking/README.md) · [配置示例](plugins/dsbot-viking/examples/pilot.json)

```sh
cd plugins/dsbot-viking
npm test
npm pack --ignore-scripts
```

项目采用 [Apache-2.0](LICENSE) 许可证。[上游归属](plugins/dsbot-viking/NOTICE.md)记录了复用的 OpenViking 模块及版本。
