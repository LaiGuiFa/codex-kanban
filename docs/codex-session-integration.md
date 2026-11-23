# Codex 桌面会话接入核验

核验日期：2026-11-23。K-004 状态：阻塞，未实施会话执行权限控制。

## 已核对的正式文档

- 桌面 Commands：<https://learn.chatgpt.com/docs/app/commands>（原 developers.openai.com/codex/app/commands 当前重定向到 reference/commands）。正式 `codex://threads/new` / `codex://new` 支持 prompt、path、originUrl；只打开会话并预填输入框，不会自动发送。列出的参数不包含模型、审批策略、权限配置或结果回传地址。
- App Server：<https://learn.chatgpt.com/docs/app-server>。协议提供 thread/start、turn/start 及 sandbox/approval 参数，入门方式是先启动 app-server 再连接其传输。它说明协议能力，不能单凭此确认当前 Windows 桌面安装向本看板开放了受支持的会话控制入口。

## 当前结论

可以研究人工点击深链接打开桌面草稿的后续功能；这不足以满足本项的自动执行、会话 ID 关联、实际生效权限回读及审批交互验收。当前未找到并验证一个同时满足这些条件、且不通过 CLI 启动 Codex 的正式桌面通道。此结论是本次核验的限制，不是断言该通道永远不存在。

未调用 Codex CLI，未探测私有桌面 IPC 或认证文件，未修改全局配置。当前聊天内可用的宿主线程工具不等于外部网页可调用的公开接口。MCP 是 Codex 调用看板工具的方向，不自动赋予看板启动桌面会话的能力。

## 恢复本项的验收条件

1. 正式支持、可认证的桌面接入入口及当前 Windows 版本的可重复连接方法。
2. 使用同一入口创建会话，返回真实 ID，且人工在桌面版可见。
3. 回读实际模型、目录、文件访问和网络权限、审批策略；请求与生效值分别保留。
4. 真实验证只读/工作区写入边界、越界审批和拒绝、断开恢复；不把保存到看板的配置等同于 Codex 已生效。
5. 全权限必须由人工明确授权，agent 不能修改或静默提升权限。

按已确认计划继续 K-005；不增加仅展示的权限下拉框，不以模拟执行或另开 CLI 替代。
