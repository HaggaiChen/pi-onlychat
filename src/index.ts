/**
 * pi-onlychat
 *
 * `/onlychat` toggles a chat-only mode for the current session.
 *
 * When enabled:
 * - Local file / shell tools (read, bash, powershell, edit, write, grep, find, ls,
 *   plus anything listed in PI_ONLYCHAT_BLOCK) are removed from the active tool set.
 * - Any call to those tools is blocked in `tool_call` (also catches nested calls,
 *   e.g. from codemode scripts, and tools re-enabled by other extensions).
 * - An `<onlychat>` section is appended to the system prompt (design option B:
 *   the original prompt is kept), telling the agent it must only converse.
 * - Non-local tools (web search, remote MCP tools, ...) stay available.
 *
 * Not intercepted: the user's own `!cmd` / `!!cmd` shell commands.
 *
 * State is session-scoped: stored with `pi.appendEntry()` on the current branch,
 * restored on /reload, resume and /tree navigation. New sessions start disabled.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_ENTRY = "onlychat-state";
const STATUS_KEY = "onlychat";
const SECTION_KEY = "onlychat";
const OFF_MESSAGE_TYPE = "onlychat-off";

/** Built-in tools that touch the local file system or run commands. */
const LOCAL_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

/** Extra tool names to block, e.g. PI_ONLYCHAT_BLOCK=apply_patch,glob */
const EXTRA_BLOCKED = (process.env.PI_ONLYCHAT_BLOCK ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);

const BLOCKED = new Set<string>([...LOCAL_TOOLS, ...EXTRA_BLOCKED]);

const ONLYCHAT_SECTION = `ONLYCHAT MODE IS ACTIVE. The user has enabled chat-only mode for this session.
This overrides any earlier instructions about tools, files or the working directory:
- You must NOT read, search, list, create, edit or delete any local file, and must NOT run shell commands. Local file and shell tools are disabled.
- Any project context above (working directory, AGENTS.md, file paths, skills) is background information only. Do not try to inspect or act on it.
- Do not claim to have read or modified any file, and do not offer to. If the user wants to discuss code or documents, ask them to paste the relevant content into the chat.
- Non-local tools that remain available (for example web search) may be used when helpful.
- Otherwise, simply converse with the user and answer their questions.`;

const OFF_MESSAGE =
	"[ONLYCHAT MODE OFF] The user has disabled chat-only mode. The earlier onlychat restrictions no longer apply; you may use your tools (including local file and shell tools) normally again.";

interface OnlyChatState {
	enabled: boolean;
	/** Active tools right before onlychat was enabled; restored when it is disabled. */
	savedTools?: string[];
}

interface CustomEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export default function onlychat(pi: ExtensionAPI): void {
	let enabled = false;
	let savedTools: string[] | undefined;

	const isBlocked = (name: string) => BLOCKED.has(name);

	function restrictTools(): void {
		const active = pi.getActiveTools();
		const allowed = active.filter((t) => !isBlocked(t));
		if (allowed.length !== active.length) pi.setActiveTools(allowed);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, enabled ? ctx.ui.theme.fg("accent", "💬 onlychat") : undefined);
	}

	function persist(): void {
		const state: OnlyChatState = { enabled, savedTools };
		pi.appendEntry(STATE_ENTRY, state);
	}

	function setEnabled(next: boolean, ctx: ExtensionContext): void {
		if (next === enabled) {
			ctx.ui.notify(`onlychat 已经是${enabled ? "启用" : "关闭"}状态`, "info");
			return;
		}

		if (next) {
			savedTools = pi.getActiveTools();
			enabled = true;
			restrictTools();
		} else {
			enabled = false;
			// Restore the snapshot, but keep any non-local tools activated meanwhile (e.g. via tool_search).
			const current = pi.getActiveTools();
			const restored = savedTools ? [...new Set([...savedTools, ...current])] : current;
			pi.setActiveTools(restored);
			savedTools = undefined;
			// Tell the model on the next prompt that the restrictions are gone.
			pi.sendMessage(
				{ customType: OFF_MESSAGE_TYPE, content: OFF_MESSAGE, display: false },
				{ deliverAs: "nextTurn" },
			);
		}

		persist();
		updateStatus(ctx);

		const suffix = ctx.isIdle() ? "" : "（当前回复结束后完全生效）";
		ctx.ui.notify(
			enabled
				? `onlychat 已启用：仅对话，不读取本地文件、无编辑权限${suffix}`
				: `onlychat 已关闭：恢复正常 pi 模式${suffix}`,
			"info",
		);
	}

	function showStatus(ctx: ExtensionContext): void {
		const blocked = [...BLOCKED].join(", ");
		ctx.ui.notify(`onlychat: ${enabled ? "启用" : "关闭"}\n禁用的本地工具: ${blocked}`, "info");
	}

	/** Rebuild state from the current branch (the last onlychat-state entry wins). */
	function restore(ctx: ExtensionContext): void {
		let state: OnlyChatState | undefined;
		for (const entry of ctx.sessionManager.getBranch() as CustomEntryLike[]) {
			if (entry.type === "custom" && entry.customType === STATE_ENTRY && entry.data) {
				state = entry.data as OnlyChatState;
			}
		}

		const wasEnabled = enabled;
		const previousSaved = savedTools;
		enabled = state?.enabled ?? false;
		savedTools = state?.savedTools;

		if (enabled) {
			restrictTools();
		} else if (wasEnabled) {
			// /tree moved to a branch where onlychat is off: undo the restriction in this runtime.
			const current = pi.getActiveTools();
			pi.setActiveTools([...new Set([...(previousSaved ?? []), ...current])]);
		}
		updateStatus(ctx);
	}

	pi.registerCommand("onlychat", {
		description: "切换纯对话模式：不读取本地文件、无编辑权限（on | off | status）",
		getArgumentCompletions: (prefix: string) => {
			const items = ["on", "off", "status"]
				.filter((v) => v.startsWith(prefix.trim()))
				.map((v) => ({ value: v, label: v }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			switch (arg) {
				case "":
				case "toggle":
					setEnabled(!enabled, ctx);
					return;
				case "on":
					setEnabled(true, ctx);
					return;
				case "off":
					setEnabled(false, ctx);
					return;
				case "status":
					showStatus(ctx);
					return;
				default:
					ctx.ui.notify(`未知参数: ${arg}。用法: /onlychat [on|off|status]`, "warning");
			}
		},
	});

	// Prompt layer (option B: append to the original system prompt as a named section).
	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions.sections;
		if (!enabled) {
			delete sections[SECTION_KEY];
			return;
		}
		sections[SECTION_KEY] = ONLYCHAT_SECTION;
		// Tool layer: re-apply in case another extension re-enabled a local tool.
		restrictTools();
	});

	// Interception layer: last line of defense.
	pi.on("tool_call", async (event) => {
		if (!enabled || !isBlocked(event.toolName)) return;
		return {
			block: true,
			reason: `onlychat 模式已启用：禁止读取本地文件或执行命令（${event.toolName}）。请直接与用户对话；如需讨论文件内容，请让用户粘贴到对话中。`,
		};
	});

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));
}
