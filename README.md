# pi-onlychat

[pi](https://pi.dev) 原生扩展：用 `/onlychat` 切换**纯对话模式**。启用后，agent 不读取任何本地文件、没有编辑权限、不执行命令，只作为大模型对话客户端使用；关闭后恢复正常 pi。

## 用法

| 命令 | 作用 |
|---|---|
| `/onlychat` | 切换 启用 ↔ 关闭 |
| `/onlychat on` / `off` | 显式启用 / 关闭 |
| `/onlychat status` | 显示当前状态与被禁用的工具 |

启用时底部状态栏显示 `💬 onlychat`。

## 启用后发生什么

1. **工具层**：从当前工具集中移除本地工具 `read`、`bash`、`powershell`、`edit`、`write`、`grep`、`find`、`ls`。网页搜索、远程 MCP 等**非本地工具仍可用**。
2. **拦截层**：即使其他扩展或 codemode 脚本调用这些工具，也会在 `tool_call` 中被阻止。
3. **提示层**：在原系统提示末尾追加 `<onlychat>` 段落，告诉 agent 只对话、不要声称或提议读写文件，需要讨论文件时请用户粘贴内容。

关闭时恢复启用前的工具集，移除 `<onlychat>` 段落，并在下一条消息中告知 agent 限制已解除。

**不拦截**：用户自己输入的 `!cmd` / `!!cmd`。

**状态范围**：仅当前会话。`/reload`、恢复同一会话、`/tree` 切换分支时会按该分支的记录恢复；新会话默认关闭。

## 安装与部署

将扩展文件复制到 `~/.pi/agent/extensions/pi-onlychat/` 目录即可，pi 会自动加载该目录下的 `index.ts`：

```bash
mkdir -p ~/.pi/agent/extensions/pi-onlychat
cp src/index.ts ~/.pi/agent/extensions/pi-onlychat/index.ts
```

也可以直接运行内置脚本完成复制：

```bash
npm run deploy
```

部署后在已打开的 pi 会话中执行 `/reload`，或重新启动 `pi` 即可生效。

## 额外屏蔽第三方工具

本扩展使用**黑名单**：未列出的工具默认放行。如果你装的其他扩展提供了能访问本地文件的工具，请通过环境变量追加：

```bash
PI_ONLYCHAT_BLOCK=subagent,apply_patch pi
```

> ⚠️ 例如 `subagent` 扩展会启动子 agent，子 agent 拥有完整的本地工具。若你安装了它，建议加入 `PI_ONLYCHAT_BLOCK`。

## 限制

- 防护边界是 pi 的工具层，不是操作系统级沙箱。
- 采用"追加"策略，原系统提示中的工作目录、`AGENTS.md` 等项目上下文仍会发送给模型（仅作背景，agent 被要求不据此操作）。

## 开发

```bash
npm install
npm run typecheck
npm run deploy
```

设计文档见 [docs/DESIGN.md](docs/DESIGN.md)。
