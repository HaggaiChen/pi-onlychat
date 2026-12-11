# pi-onlychat 设计文档

> 状态：v0.3（已实现，基于 pi 1.9.0 核对 API） ｜ 目标：pi（`@earendil-works/pi-coding-agent`）原生 Extension ｜ 实现：[src/index.ts](../src/index.ts)

## 0. 实现与草案的差异（v0.3）

对照本机 pi 1.9.0 的 `docs/extensions.md` 后做了以下调整：

| 项 | 草案 | 实现 |
|---|---|---|
| 系统提示追加方式 | 返回 `systemPrompt: event.systemPrompt + ...` | 写入 `event.systemPromptOptions.sections.onlychat`（官方推荐：pi 只对变更段落打补丁，不破坏 prompt cache；关闭时删除该段） |
| 本地工具黑名单 | 7 个 | 增加 `powershell`，共 8 个 |
| 状态恢复 | `getEntries()` | `getBranch()`（官方建议按当前分支重建）+ 监听 `session_tree` |
| 工具兜底 | 仅 `tool_call` | `before_agent_start` 中再次过滤 activeTools + `tool_call` 拦截（也覆盖 codemode 嵌套调用） |
| 关闭时恢复工具 | 直接恢复快照 | 快照 ∪ 当前工具（保留期间新激活的非本地工具） |

已验证（`pi --mode json` 实测）：启用后请求中不含本地工具、模型拒绝读文件且无工具调用；关闭后 `<onlychat>` 段被移除、工具恢复、模型可正常 `read`；`PI_ONLYCHAT_BLOCK` 生效。

## 1. 背景与目标

pi 默认是一个 coding agent：会带上 `read` / `bash` / `edit` / `write` 等工具，可以读写本地文件、执行命令。有时用户只想把 pi 当作"对话客户端"来用——问问题、讨论方案、翻译、写作——不希望 agent 去翻本地文件，更不希望它改东西。

**pi-onlychat** 提供一个可切换的"纯对话模式"：

| 状态 | 行为 |
|---|---|
| **关闭（默认 / 未激活）** | 完全不干预，pi 正常工作 |
| **启用（激活）** | agent 被告知"本会话只对话、不读本地文件、无编辑权限"；同时在机制层面**移除并拦截**所有接触本地文件系统 / 执行命令的工具。非本地工具（如 web 搜索、远程 API 类工具）照常可用 |

切换方式：在 pi 输入框输入 `/onlychat`。

### 已确认的决策

| # | 问题 | 决策 |
|---|---|---|
| 1 | 系统提示策略 | **方案 B：追加**。保留 pi 原系统提示，在末尾追加 onlychat 约束 |
| 2 | 非本地工具 | **允许使用**。只禁用本地文件 / shell 类工具（黑名单策略） |
| 3 | 用户手动 `!cmd` | **不拦截**。属于用户本人操作，照常执行 |
| 4 | 跨会话记忆 | **不需要**。新会话一律默认关闭；状态只在当前会话内有效 |

### 非目标
- 不做操作系统级沙箱（防护边界 = pi 的工具层）。
- 不阻止**用户本人**的主动行为：粘贴文件内容、`!cmd`、CLI 启动参数 `@file` 附带文件。

## 2. 可行性结论

**容易实现。** 核心代码约 100–150 行 TypeScript，单文件。pi Extension API 提供了全部所需能力，官方 `examples/extensions/plan-mode`（`/plan` 切换只读模式）与本需求结构几乎一致，可作为参照。

| 需求 | pi Extension API |
|---|---|
| `/onlychat` 命令 | `pi.registerCommand("onlychat", { handler })` |
| 让模型"看不到"本地工具 | `pi.getActiveTools()` / `pi.setActiveTools(names)` |
| 兜底拦截 | `pi.on("tool_call", …)` → `return { block: true, reason }` |
| 告诉 agent 当前是纯对话模式 | `pi.on("before_agent_start", …)` → `event.systemPromptOptions.sections.onlychat = …` |
| 状态显示 | `ctx.ui.setStatus("onlychat", …)`、`ctx.ui.notify()` |
| 会话内状态保持（`/reload`、恢复本会话、分支切换） | `pi.appendEntry("onlychat-state", …)` + `session_start` 时从 `ctx.sessionManager.getEntries()` 恢复 |

> [!NOTE]
> API 细节基于 pi 官方 `docs/extensions.md` 与 `plan-mode` 示例整理。实现前需以本机安装版本自带的文档和 `ExtensionAPI` 类型定义核对签名。

## 3. 架构

```mermaid
flowchart TD
    U["用户输入 /onlychat"] --> C["registerCommand handler"]
    C -->|toggle| S{"enabled?"}
    S -->|启用| E1["保存 activeTools 快照<br/>移除本地工具"]
    S -->|关闭| D1["恢复快照"]
    E1 --> P["appendEntry 记录状态<br/>setStatus 显示徽标"]
    D1 --> P

    M["用户发消息"] --> B["before_agent_start"]
    B -->|enabled| SP["原 systemPrompt + onlychat 约束"]
    SP --> LLM["LLM"]
    LLM -->|调用非本地工具| OK["正常执行"]
    LLM -->|调用本地工具| T["tool_call 拦截<br/>block: true"]
```

### 3.1 状态模型

```ts
interface OnlyChatState {
  enabled: boolean;
  savedTools?: string[]; // 启用前的 activeTools 快照，关闭时恢复
}
```

- 保存在扩展闭包内存中。
- 每次切换时 `pi.appendEntry("onlychat-state", state)` 写入**当前会话**的 JSONL。
- `session_start` 时倒序查找当前会话最后一条 `onlychat-state` 条目：
  - 新会话（无条目）→ 关闭状态（满足"不跨会话记忆"）；
  - `/reload` 或恢复同一会话 → 还原该会话中的状态。
- 分支切换（`/tree`、`/fork`）同理按当前分支上的条目恢复。

### 3.2 工具策略：黑名单

本地工具黑名单（pi 内置的文件 / shell 工具）：

```ts
const LOCAL_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
```

- **启用**：`savedTools = pi.getActiveTools()`；`pi.setActiveTools(savedTools.filter(t => !blocked(t)))`。web 搜索、MCP 远程工具等其余工具保留。
- **关闭**：`pi.setActiveTools(savedTools)` 恢复原状。
- **可扩展黑名单**：第三方扩展注册的工具若也会访问本地文件（如某个 `glob`、`apply_patch`），通过环境变量 `PI_ONLYCHAT_BLOCK=tool_a,tool_b` 追加到黑名单。

> [!WARNING]
> 黑名单策略意味着：未知的第三方工具默认**放行**。如果安装了会读写本地文件的自定义工具，需要手动加入黑名单。README 中需写明。

### 3.3 三层防护

1. **提示层**：`before_agent_start` 在原系统提示末尾追加 onlychat 约束（见 3.4）。
2. **工具层**：本地工具从 activeTools 移除，模型请求中不再携带其定义。
3. **拦截层**：`tool_call` 中若 `enabled` 且工具在黑名单内 → `{ block: true, reason }`。防御其他扩展之后又把工具加回来。

### 3.4 系统提示（方案 B：追加）

保留 pi 原系统提示（含 cwd、`AGENTS.md`、skills 等），在末尾追加：

```text
## ONLYCHAT MODE (ACTIVE)
The user has enabled onlychat mode for this session. This overrides any
earlier instructions about tools, files or the working directory:
- You must NOT read, search, list, create, edit or delete any local file,
  and must NOT run shell commands. Local file/shell tools are disabled.
- Any project context above (working directory, AGENTS.md, file paths) is
  background information only. Do not try to inspect or act on it.
- Do not claim to have read or modified any file, and do not offer to.
  If the user wants to discuss code or documents, ask them to paste the
  relevant content into the chat.
- Non-local tools that remain available (e.g. web search) may be used
  when helpful.
- Otherwise, simply converse with the user and answer their questions.
```

> [!NOTE]
> 方案 B 下项目上下文（cwd、AGENTS.md 内容）仍会随系统提示发给模型——这是选定方案的已知取舍。约束文本中已声明这些仅作背景，不得据此操作。

### 3.5 关闭时

- `setActiveTools(savedTools)` 恢复；`before_agent_start` 不再追加（返回 `undefined`）；清除状态栏徽标。
- 通过 `pi.sendMessage(..., { deliverAs: "nextTurn" })` 注入一条隐藏提示："onlychat 模式已关闭，可以正常使用工具"，避免模型受历史上下文影响继续拒绝使用工具。

## 4. 命令设计

| 输入 | 行为 |
|---|---|
| `/onlychat` | 切换（关闭 ↔ 启用），`notify` 当前状态 |
| `/onlychat on` / `off` | 显式设置 |
| `/onlychat status` | 显示当前状态及被禁用的工具列表 |

## 5. 边界情况

| 场景 | 处理 |
|---|---|
| 启用后模型仍试图调用本地工具 | 工具已移除 + `tool_call` 拦截 + 提示层约束 |
| 模型使用 web 搜索等非本地工具 | 放行 |
| 第三方本地类工具 | 默认放行，需通过 `PI_ONLYCHAT_BLOCK` 加入黑名单 |
| 用户 `!cmd` | 不拦截（已确认） |
| 输入框 `@` 引用文件 | `@` 只做路径补全，内容需模型 `read`，已禁用即无效 |
| agent 运行中切换 | 若 `!ctx.isIdle()`，提示"将在下一轮生效"（工具变更与提示追加均在下一次 `before_agent_start` 起作用） |
| 新开会话 | 默认关闭（不跨会话记忆） |
| `/reload`、恢复同一会话、分支切换 | 按当前会话 / 分支内的 `onlychat-state` 条目恢复 |
| 防护边界 | 仅 pi 工具层，非 OS 级沙箱 |

## 6. 项目结构

```text
pi-onlychat/
├── package.json      # 类型检查与 deploy 复制脚本
├── src/
│   └── index.ts      # default export (pi: ExtensionAPI) => void
├── docs/
│   └── DESIGN.md
├── README.md
└── tsconfig.json     # 仅供类型检查；pi 用 jiti 直接加载 .ts，无需构建
```

部署方式（唯一方式）：将运行文件复制到 `~/.pi/agent/extensions/pi-onlychat/`（`src/index.ts` → `index.ts`），与本机扩展目录结构保持一致；可通过 `npm run deploy` 一键复制。

## 7. 核心代码骨架（草案，最终实现以 src/index.ts 为准）

```ts
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY = "onlychat-state";
const LOCAL_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const EXTRA = (process.env.PI_ONLYCHAT_BLOCK ?? "").split(",").map(s => s.trim()).filter(Boolean);
const BLOCKED = new Set([...LOCAL_TOOLS, ...EXTRA]);

const ONLYCHAT_APPENDIX = `\n\n## ONLYCHAT MODE (ACTIVE)\n...见 3.4...`;

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let savedTools: string[] | undefined;

  function apply(ctx: ExtensionContext) {
    if (enabled) {
      const base = savedTools ?? pi.getActiveTools();
      pi.setActiveTools(base.filter(t => !BLOCKED.has(t)));
      ctx.ui.setStatus("onlychat", "💬 onlychat");
    } else {
      if (savedTools) pi.setActiveTools(savedTools);
      ctx.ui.setStatus("onlychat", undefined);
    }
  }

  function setEnabled(next: boolean, ctx: ExtensionContext) {
    if (next === enabled) return;
    if (next) savedTools = pi.getActiveTools();
    enabled = next;
    apply(ctx);
    pi.appendEntry(ENTRY, { enabled, savedTools });
    if (!enabled) {
      pi.sendMessage(
        { customType: "onlychat", content: "Onlychat mode is now OFF. You may use tools normally again.", display: false },
        { deliverAs: "nextTurn" },
      );
    }
    ctx.ui.notify(enabled ? "onlychat 已启用：仅对话，不访问本地文件" : "onlychat 已关闭", "info");
  }

  pi.registerCommand("onlychat", {
    description: "切换纯对话模式（不读本地文件、无编辑权限）",
    handler: async (args, ctx) => {
      const a = (args ?? "").trim();
      if (a === "status") {
        ctx.ui.notify(`onlychat: ${enabled ? "启用" : "关闭"}；禁用工具: ${[...BLOCKED].join(", ")}`, "info");
        return;
      }
      setEnabled(a === "on" ? true : a === "off" ? false : !enabled, ctx);
    },
  });

  pi.on("before_agent_start", async (event) => {
    if (!enabled) return;
    return { systemPrompt: event.systemPrompt + ONLYCHAT_APPENDIX }; // 方案 B：追加
  });

  pi.on("tool_call", async (event) => {
    if (enabled && BLOCKED.has(event.toolName)) {
      return { block: true, reason: "onlychat 模式：禁止访问本地文件与执行命令" };
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    const last = ctx.sessionManager
      .getEntries()
      .filter((e: any) => e.type === "custom" && e.customType === ENTRY)
      .pop() as any;
    enabled = last?.data?.enabled ?? false; // 新会话无条目 → 默认关闭
    savedTools = last?.data?.savedTools;
    apply(ctx);
  });
}
```

## 8. 实施计划

1. **核对 API**：对照本机 pi 版本的 `docs/extensions.md`、`plan-mode` 示例与类型定义，确认事件名、返回值、`sendMessage` / `appendEntry` 签名，以及分支切换对应的事件名。
2. **MVP**：命令切换 + 黑名单工具过滤 + 系统提示追加 + `tool_call` 拦截 + 状态栏。
3. **会话内恢复**：`appendEntry` + `session_start` / 分支事件。
4. **增强**：`on/off/status` 子命令、`PI_ONLYCHAT_BLOCK`、关闭时的提示消息。
5. **测试**：
   - 启用后让模型"读一下 package.json" → 拒绝，且无本地工具调用；
   - 启用后 web 搜索类工具仍可用；
   - `!ls` 照常执行；
   - 关闭后恢复正常工具使用；
   - `/reload` 后状态保持；新开会话默认关闭。
6. **部署**：将 `src/index.ts` 复制到 `~/.pi/agent/extensions/pi-onlychat/index.ts`，并验证 `pi` 自动发现加载。
