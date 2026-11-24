# 来源说明

本项目参考 cloader/dsh-taskboard（本地同级目录 `dsh-taskboard-dev`）的任务看板功能进行独立前端重写。

原项目作者：cloader。原项目采用 Apache License 2.0，其许可证副本保留于 `LICENSE`。

本版本的主要变化：移除 DSH 插件宿主依赖，新增独立 React Web 页面、六个队列、本地 TypeScript 服务与文件台账、人工审查验收、受限 MCP 工具、任务附件、只读项目 Git diff 和 Codex App Server stdio 会话桥接。旧浏览器数据仅保留显式导入入口；当前功能及待验收边界见 `README.md` 和 `docs/project-handoff.md`。

React、React DOM、Lucide、Vite、TypeScript、MCP SDK、Zod 及其依赖的许可证以对应安装包为准。
