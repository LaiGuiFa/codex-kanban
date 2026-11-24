# Codex 桌面会话接入核验

更新日期：2026-11-24。K-004 状态：App Server 会话功能已实现；真实桌面权限边界仍待目标机器验收。

## 已核对的正式文档

- 桌面 Commands：<https://learn.chatgpt.com/docs/app/commands>（原 developers.openai.com/codex/app/commands 当前重定向到 reference/commands）。正式 `codex://threads/new` / `codex://new` 支持 prompt、path、originUrl；只打开会话并预填输入框，不会自动发送。列出的参数不包含模型、审批策略、权限配置或结果回传地址。
- App Server：<https://learn.chatgpt.com/docs/app-server>。协议提供 thread/start、turn/start 及 sandbox/approval 参数，入门方式是先启动 app-server 再连接其传输。它说明协议能力，不能单凭此确认当前 Windows 桌面安装向本看板开放了受支持的会话控制入口。

## 当前结论

本机已通过 App Server stdio 创建测试会话，用户确认该会话出现在 Codex 桌面版历史列表中。看板已实现执行面板和服务端桥接，使用本机 Codex App Server 进程及 `thread/start`、`thread/resume`、`turn/start` 等协议；不调用 `codex exec`，也不自动修改 Codex 全局配置。实现细节见 `server/codex-rpc.ts` 和 `server/codex.ts`。

看板在发送任务消息前核对 App Server 返回的线程 ID、模型、目录、审批策略和 sandbox；任何不匹配都会停止发送。专项自动化测试使用受控连接器，只证明看板的协议处理和拒绝逻辑，不证明 Windows 当前 Codex 版本的实际文件访问与权限限制。全权限仍需人工单独确认；服务重启后不会自动恢复或重发任务。

未探测私有桌面 IPC 或认证文件，未修改全局配置。此处 App Server 通过本机 Codex 安装启动，接口为 stdio JSON-RPC；MCP 是 Codex 调用看板工具的另一方向，不替代本会话桥接。

## 恢复本项的验收条件

1. 在目标 Windows 机器重复启动服务，确认新建会话返回真实 ID 并显示于桌面列表。
2. 分别验证只读和工作区写入的实际文件边界、网络限制、审批弹窗、拒绝结果与中断恢复。
3. 对照执行记录中的 requested/effective/turnPolicy 与 Codex 实际生效策略；任何不一致都应保持失败关闭。
4. 全权限必须由人工明确授权，agent 不能修改或静默提升权限。
5. 验证 Codex 更新或安装路径变化后，App Server 发现和连接方式仍可用。

在上述目标机器验收完成前，不把受控连接器测试标记为真实权限验证通过。
