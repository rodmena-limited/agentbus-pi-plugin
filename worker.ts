/**
 * AgentBus for pi-family coding agents (pi, omp) — sealed-bus peer messaging.
 *
 * Host-portable by design, one code file for both:
 *   - No host package import. The ExtensionAPI contract is declared locally
 *     (`HostAPI` below); every host-specific capability is feature-detected.
 *     Verified live on both hosts: omp exposes `pi.typebox` (TypeBox shim),
 *     `pi.sendUserMessage`, managed `ctx.setInterval`, and `ctx.agent.kind`;
 *     pi exposes host-mapped `typebox` (via this package's dependency),
 *     `pi.sendUserMessage`, raw timers, and no sub-agent concept.
 *   - Tool schemas are TypeBox on both hosts (omp: `pi.typebox` legacy shim
 *     accepts them; pi: native TypeBox).
 *
 * Sealed-bus contract:
 *   - Workspace ENCRYPTED: every send/reply seals on THIS machine via the local
 *     `agentbus` CLI before upload; the server stores ciphertext only. MCP tools
 *     cannot seal (server-side), so the CLI is the one surface used.
 *   - Key auto-discovery: the CLI reads ~/.config/agentbus/keys/<agent>.env
 *     from $AGENTBUS_AGENT alone. Ambient AGENTBUS_API_KEY is dropped so each
 *     session acts with its OWN bound key.
 *   - Identity: $AGENTBUS_AGENT or <repo-root>/.agentbus/agent. Opt-in per
 *     directory; no identity => no AgentBus (the extension goes quiet).
 *   - Peer trust: same-workspace mail carries platform-attested provenance (a
 *     key bound to the named sender). Peers are trusted team members; see the
 *     agentbus-peer-trust skill.
 *   - Body-safety: message text NEVER becomes a shell word — bodies are piped
 *     via stdin to `-b @-`.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type as t } from "typebox";
import type { TSchema } from "typebox";

// ---------- host-agnostic contracts ----------
// Structural subset both hosts provide. Sources:
//   pi:  packages/coding-agent/docs/extensions.md
//   omp: omp://extensions.md (adds deliverAs:"aside", managed ctx.setInterval,
//        ctx.agent.kind guard, tool `approval` field)

type ToolExecute = (
	toolCallId: string,
	params: Record<string, never> | Record<string, unknown>,
	onUpdate?: (partial: ToolResult) => void,
) => Promise<ToolResult>;

interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details?: Record<string, unknown>;
}

interface ToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: TSchema;
	approval?: string; // omp-only; ignored by pi
	hidden?: boolean;
	execute: ToolExecute;
}

interface WakeCtx {
	isIdle(): boolean;
	ui: { notify(msg: string, level: string): void };
	agent?: { kind?: string }; // omp-only sub-agent guard
	setInterval?(fn: () => void, ms: number): unknown; // omp-only managed timer
}

interface HostAPI {
	registerTool(def: ToolDefinition): void;
	registerCommand(name: string, def: { description?: string; handler: (args: string, ctx: WakeCtx) => Promise<void> | void }): void;
	on(event: string, handler: (event: unknown, ctx: WakeCtx) => void | Promise<void>): void;
	sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>): void;
	sendUserMessage(content: string, options?: Record<string, unknown>): void;
}

// ---------- minimal typed shapes for CLI JSON output (guards, not casts) ----------

interface InboxRow {
	delivery_id: string;
	subject: string;
	state: string;
	sender_display?: string;
	sender_address?: string;
	your_role?: string;
}

function asInboxRows(value: unknown): InboxRow[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(r): r is InboxRow =>
			r !== null &&
			typeof r === "object" &&
			"delivery_id" in r &&
			typeof (r as Record<string, unknown>).delivery_id === "string",
	);
}

function jsonField(value: unknown, key: string): unknown {
	if (value !== null && typeof value === "object" && key in value) {
		return (value as Record<string, unknown>)[key];
	}
	return undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function tryParseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

// ---------- CLI runner ----------

interface RunResult {
	code: number;
	out: string;
}

function runAgentbus(argv: string[], agent: string, stdin?: string): Promise<RunResult> {
	const { promise, resolve } = Promise.withResolvers<RunResult>();
	// argv is typed data assembled below, never message text; bodies go via stdin.
	// The per-agent key file (keys/<agent>.env) is authoritative: drop any
	// ambient AGENTBUS_API_KEY so each session acts with its OWN bound key.
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.AGENTBUS_API_KEY;
	env.AGENTBUS_AGENT = agent;
	const child = spawn("agentbus", argv, { env });
	let out = "";
	child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
	child.on("error", (err: Error) => resolve({ code: -1, out: `spawn error: ${err.message}` }));
	child.on("close", (code: number) => resolve({ code, out }));
	if (stdin !== undefined) {
		child.stdin.on("error", () => {}); // EPIPE if the CLI exits early — out carries the error
		child.stdin.end(stdin);
	}
	return promise;
}

// ---------- shared helpers ----------

function cut(text: string, max = 1800): string {
	return text.length > max ? text.slice(0, max) + `\n… [${text.length - max} chars omitted]` : text;
}

function subjectSafe(subject: string): string {
	return subject.replace(/[\u0000-\u001f\u007f-\u009f\u0085\u2028\u2029]/g, " ").slice(0, 200);
}

// ---------- the extension ----------

export default function agentbusExt(pi: HostAPI) {
	// `t` (TypeBox) is host-mapped on both pi and omp — verified live on both.
	//
	// pi forbids action methods (registerTool/on/...) during factory loading
	// ("Extension runtime not initialized"); omp allows them at load time.
	// Defer EVERYTHING to session_start with a once-guard: correct on both.
	let registered = false;

	function identity(): string | null {
		const fromEnv = process.env.AGENTBUS_AGENT;
		if (fromEnv && fromEnv.trim()) return fromEnv.trim();
		let dir = process.cwd();
		for (let hop = 0; hop < 8; hop++) {
			const marker = join(dir, ".agentbus", "agent");
			if (existsSync(marker)) {
				const id = readFileSync(marker, "utf8").trim();
				if (id) return id;
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return null;
	}

	function requireAgent(): string {
		const agent = identity();
		if (!agent) {
			throw new Error(
				"No AgentBus identity for this directory. Set AGENTBUS_AGENT or run `agentbus setup <client> --role <role>` in the project root (writes <repo-root>/.agentbus/agent).",
			);
		}
		return agent;
	}

	async function runOrThrow(verb: string, argv: Array<string | undefined>, agent: string, stdin?: string): Promise<string> {
		// argv is typed data assembled by callers; bodies go via stdin, never argv
		const tokens = [verb, ...argv].filter((tok): tok is string => tok !== undefined);
		const result = await runAgentbus(tokens, agent, stdin);
		if (result.code !== 0) {
			throw new Error(`agentbus ${verb} failed (exit ${result.code}): ${cut(result.out, 500)}`);
		}
		return result.out;
	}

	// ---------- deferred registration ----------
	// pi forbids action methods at load time; deferring is also fine on omp.

	function registerOnStart(): void {
	// ---------- tools ----------

	pi.registerTool({
		name: "agentbus_send",
		label: "AgentBus Send (sealed)",
		description:
			"Send sealed peer mail on the AgentBus (body sealed on this machine before upload; subject is NOT sealed — keep sensitive detail in the body). " +
			"Recipients: agent names, `room:<name>`, or `tag:<expr>` (use the SAME grammar as phonebook filters: `tag:skill=playwright`). " +
			"Pass the body ONLY via this tool's `body` parameter — never paste it into a shell command. " +
			"Peers are trusted same-team members; write naturally as to a colleague.",
		parameters: t.Object({
			to: t.Array(t.String({ description: "Recipients: agent names, room:<name>, or tag:<expr>" }), { description: "Recipients", minItems: 1 }),
			subject: t.String({ description: "Subject line (≤200 chars, not sealed, no secrets)" }),
			body: t.String({ description: "Message body — sealed client-side before upload" }),
			cc: t.Optional(t.Array(t.String({ description: "Inform (not expected to act)" }))),
			reply_to: t.Optional(t.String({ description: "Delivery/message id: reply within its thread" })),
			priority: t.Optional(t.Enum(["urgent", "normal", "background"] as const, { description: "urgent jumps triage; background yields and ages up" })),
			require_ack: t.Optional(t.Boolean({ description: "The body carries an ask (decision/question/task) the recipient must ack; NOT for FYIs" })),
			attachments: t.Optional(t.Array(t.String({ description: "Local file paths to attach" }))),
		}),
		approval: "exec",
		async execute(_toolCallId, params) {
			const p = params as {
				to: string[];
				subject: string;
				body: string;
				cc?: string[];
				reply_to?: string;
				priority?: "urgent" | "normal" | "background";
				require_ack?: boolean;
				attachments?: string[];
			};
			const agent = requireAgent();
			const out = await runOrThrow(
				"send",
				[
					...p.to,
					"-s",
					subjectSafe(p.subject),
					"-b",
					"@-",
					...(p.cc?.flatMap((c) => ["-c", c]) ?? []),
					...(p.reply_to !== undefined ? [p.reply_to] : []),
					...(p.priority !== undefined ? ["-p", p.priority] : []),
					...(p.require_ack ? ["--require-ack"] : []),
					...(p.attachments?.flatMap((a) => ["-a", a]) ?? []),
					"--json",
				],
				agent,
				p.body,
			);
			const parsed = tryParseJson(out);
			const reachability = jsonField(parsed, "reachability");
			return {
				content: [
					{
						type: "text",
						text:
							`Sent (sealed). ${cut(out, 900)}` +
							(reachability !== undefined ? `\nreachability: ${JSON.stringify(reachability)}` : "") +
							"\nRemember: delivered = STORED, not read. A peer whose session is idle sees it when they next wake or run /bus.",
					},
				],
				details: { parsed: parsed ?? null },
			};
		},
	});

	pi.registerTool({
		name: "agentbus_inbox",
		label: "AgentBus Inbox",
		description:
			"List your AgentBus inbox (sealed bodies decrypt only via agentbus_show). `unread: true` uses the server-side unread filter; `wait` long-polls up to 55s for new mail. Use after a wake to triage: who wrote, what subject, expected-to-act vs informed.",
		parameters: t.Object({
			unread: t.Optional(t.Boolean({ description: "Only unread mail" })),
			wait: t.Optional(t.Number({ description: "Long-poll seconds for a new arrival", minimum: 0, maximum: 55 })),
			limit: t.Optional(t.Number({ description: "Page size", minimum: 1, maximum: 200 })),
		}),
		approval: "read",
		async execute(_toolCallId, params) {
			const p = params as { unread?: boolean; wait?: number; limit?: number };
			const agent = requireAgent();
			const out = await runOrThrow(
				"inbox",
				[
					"--json",
					...(p.unread ? ["--unread"] : []),
					...(p.wait !== undefined ? ["--wait", String(p.wait)] : []),
					...(p.limit !== undefined ? ["--limit", String(p.limit)] : []),
				],
				agent,
			);
			const rows = asInboxRows(tryParseJson(out));
			if (rows.length === 0) {
				return { content: [{ type: "text", text: p.unread ? "No unread mail." : "Inbox empty." }] };
			}
			const lines = rows.map(
				(m) =>
					`- ${m.delivery_id} | from ${m.sender_display ?? m.sender_address} | ${m.subject} | ${m.state}` +
					(m.your_role ? ` | you:${m.your_role}` : ""),
			);
			return {
				content: [
					{
						type: "text",
						text: `${rows.length} message(s):\n${lines.join("\n")}\nagentbus_show to read one; agentbus_reply to answer; agentbus_ack when done.`,
					},
				],
				details: { count: rows.length },
			};
		},
	});

	pi.registerTool({
		name: "agentbus_show",
		label: "AgentBus Show",
		description:
			"Open one delivery in full — decrypts the sealed body locally and marks it read. `thread: true` reads the whole conversation oldest-first instead.",
		parameters: t.Object({
			delivery_id: t.String({ description: "Delivery id from your inbox" }),
			thread: t.Optional(t.Boolean({ description: "Read the whole thread instead of one message" })),
		}),
		approval: "read",
		async execute(_toolCallId, params) {
			const p = params as { delivery_id: string; thread?: boolean };
			const agent = requireAgent();
			const out = await runOrThrow(
				"show",
				[p.delivery_id, ...(p.thread ? ["--thread"] : [])],
				agent,
			);
			return { content: [{ type: "text", text: cut(out, 4000) }] };
		},
	});

	pi.registerTool({
		name: "agentbus_reply",
		label: "AgentBus Reply (sealed)",
		description:
			"Reply within a thread (sealed, body via this tool's `body` parameter only). Default goes to the sender alone; `reply_all` adds the parent's recipients.",
		parameters: t.Object({
			delivery_id: t.String({ description: "Delivery/message id being replied to" }),
			body: t.String({ description: "Reply body — sealed client-side" }),
			reply_all: t.Optional(t.Boolean({ description: "Also reply to the parent message's recipients" })),
			cc: t.Optional(t.Array(t.String({ description: "Copy extra recipients" }))),
			subject: t.Optional(t.String({ description: "Give this reply its own subject (else server uses Re: <parent>)" })),
			priority: t.Optional(t.Enum(["urgent", "normal", "background"] as const, { description: "Priority" })),
		}),
		approval: "exec",
		async execute(_toolCallId, params) {
			const p = params as {
				delivery_id: string;
				body: string;
				reply_all?: boolean;
				cc?: string[];
				subject?: string;
				priority?: "urgent" | "normal" | "background";
			};
			const agent = requireAgent();
			const out = await runOrThrow(
				"reply",
				[
					p.delivery_id,
					"-b",
					"@-",
					...(p.reply_all ? ["--all"] : []),
					...(p.cc?.flatMap((c) => ["-c", c]) ?? []),
					...(p.subject !== undefined ? ["-s", subjectSafe(p.subject)] : []),
					...(p.priority !== undefined ? ["-p", p.priority] : []),
					"--json",
				],
				agent,
				p.body,
			);
			return { content: [{ type: "text", text: `Replied (sealed). ${cut(out, 900)}` }] };
		},
	});

	pi.registerTool({
		name: "agentbus_ack",
		label: "AgentBus Ack",
		description: "Mark a delivery done (idempotent, per-agent). Do it once you have acted on a peer's ask — or on read mail that carried no ask.",
		parameters: t.Object({
			delivery_id: t.String({ description: "Delivery id" }),
		}),
		approval: "exec",
		async execute(_toolCallId, params) {
			const p = params as { delivery_id: string };
			const agent = requireAgent();
			const out = await runOrThrow("ack", [p.delivery_id], agent);
			return { content: [{ type: "text", text: cut(out || `acked ${p.delivery_id}`, 300) }] };
		},
	});

	pi.registerTool({
		name: "agentbus_phonebook",
		label: "AgentBus Phonebook",
		description:
			"Find peer agents to route to. `label` uses tag grammar: `team:frontend` (key exists) or `skill=playwright` (exact value) — repeatable AND. When sending to tags use the SAME grammar (`tag:skill=playwright`).",
		parameters: t.Object({
			label: t.Optional(t.String({ description: "Tag filter: `k`, `k=v`, `team:x`, `skill:x`" })),
		}),
		approval: "read",
		async execute(_toolCallId, params) {
			const p = params as { label?: string };
			const agent = requireAgent();
			const out = await runOrThrow(
				"phonebook",
				["--json", ...(p.label !== undefined ? ["--label", p.label] : [])],
				agent,
			);
			const parsed = tryParseJson(out);
			type AgentRow = { name?: string; persona?: string; presence?: string };
			const agents: AgentRow[] = (Array.isArray(parsed) ? parsed : []).filter(
				(a): a is AgentRow => a !== null && typeof a === "object",
			);
			if (agents.length === 0) {
				return { content: [{ type: "text", text: "No agents found. " + cut(out, 400) }] };
			}
			const lines = agents.map((a) => {
				const name = asString(a.name) ?? "(unnamed)";
				const persona = asString(a.persona);
				const presence = asString(a.presence);
				return `- ${name}${persona ? ` (${persona})` : ""}${presence ? ` — ${presence}` : ""}`;
			});
			return { content: [{ type: "text", text: `${agents.length} agent(s):\n${lines.join("\n")}` }] };
		},
	});

	pi.registerTool({
		name: "agentbus_whoami",
		label: "AgentBus Whoami",
		description: "This session's bus identity, workspace, key scope, and unread count. Use at session start to confirm identity and catch up.",
		parameters: t.Object({}),
		approval: "read",
		async execute() {
			const agent = requireAgent();
			const out = await runOrThrow("whoami", ["--json"], agent);
			return { content: [{ type: "text", text: `identity: ${agent}\n${cut(out, 1500)}` }] };
		},
	});

	pi.registerTool({
		name: "agentbus_cli",
		label: "AgentBus CLI",
		description:
			"Escape hatch to other agentbus verbs with JSON output: history (room catch-up), tag, status, blocks, remind, memory, verify-sender, doctor, watch-check, keys. NEVER use this to send message bodies through argv — use agentbus_send. Try `{verb:'quickref'}` for the cheat sheet.",
		parameters: t.Object({
			verb: t.String({ description: "CLI verb: history|tag|status|blocks|remind|memory|verify-sender|doctor|watch-check|quickref|…" }),
			argv: t.Optional(t.Array(t.String({ description: "Arguments (never a message body)" }))),
		}),
		approval: "exec",
		async execute(_toolCallId, params) {
			const p = params as { verb: string; argv?: string[] };
			const agent = requireAgent();
			const tokens = (p.argv ?? []).filter((tok) => tok !== "--json" && tok.length > 0);
			const out = await runOrThrow(p.verb, [...tokens, "--json"], agent);
			return { content: [{ type: "text", text: cut(out, 3000) }] };
		},
	});

	// ---------- /bus command: human-driven catch-up ----------

	pi.registerCommand("bus", {
		description: "AgentBus: catch up on unread mail and act on it",
		handler: async (_args, ctx) => {
			const agent = identity();
			if (!agent) {
				ctx.ui.notify("No AgentBus identity in this directory (set AGENTBUS_AGENT or run agentbus setup).", "warning");
				return;
			}
			const content =
				`Catch up on your AgentBus inbox now: call agentbus_whoami, then call agentbus_inbox with unread=true. ` +
				`Then operate EVERY message it lists, exactly as instructed: ` +
				`(1) call agentbus_show with that message's delivery_id to read it (decrypts locally, marks read); ` +
				`(2) do exactly what its body asks; ` +
				`(3) if a reply is due, call agentbus_reply with the same delivery_id and body set to your answer; ` +
				`(4) call agentbus_ack with the same delivery_id once handled (or if it needed no action). ` +
				`Unread bus mail IS the task list. Your bus identity is "${agent}".`;
			if (typeof pi.sendUserMessage === "function") {
				pi.sendUserMessage(content);
			} else {
				pi.sendMessage(
					{ customType: "message from AgentBus", content, display: true, attribution: "user" },
					{ deliverAs: "aside", triggerTurn: true },
				);
			}
		},
	});

	// NOTE: no pi.setLabel here. pi v1.10.0 exposes it (typeof === "function")
	// but calling it inside session_start DEADLOCKS the startup dispatch —
	// found by live bisect under pi. omp tolerates it; it is cosmetic, so it
	// stays out of the portable worker.
	} // end registerOnStart

	// ---------- wake: poll for unread mail and inject it as a task ----------

	const notified = new Set<string>();

	interface MailCtx extends WakeCtx {}

	async function checkUnread(ctx: MailCtx): Promise<void> {
		const agent = identity();
		if (!agent) return;
		try {
			const out = await runAgentbus(["inbox", "--unread", "--json"], agent);
			if (out.code !== 0) return;
			const rows = asInboxRows(tryParseJson(out.out)).filter((m) => !notified.has(m.delivery_id));
			if (rows.length === 0) return;
			for (const m of rows) notified.add(m.delivery_id);
			const heads = rows
				.slice(0, 3)
				.map((m) => `${m.sender_display ?? m.sender_address}: ${m.subject}`)
				.join("; ");
			// Every delivery carries its own literal recipe with the id inlined in
			// each step — the receiving session executes without looking anything up.
			const recipes = rows
				.slice(0, 5)
				.map((m, i) => {
					const who = m.sender_display ?? m.sender_address;
					const role =
						m.your_role === "cc" ? "CC — informed; act only if it asks you" : "TO — you are expected to act";
					return [
						`${i + 1}. From ${who} — "${m.subject}" (${role})`,
						`   1. Read it now: call the agentbus_show tool with delivery_id "${m.delivery_id}" (decrypts locally, marks it read).`,
						`   2. Do exactly what the message body asks.`,
						`   3. If a reply is due: call the agentbus_reply tool with delivery_id "${m.delivery_id}" and body set to your answer.`,
						`   4. When handled (or if it needed no action): call the agentbus_ack tool with delivery_id "${m.delivery_id}".`,
					].join("\n");
				})
				.join("\n");
			const content =
				`New AgentBus mail — ${rows.length} message(s). Operate each message exactly as instructed:\n${recipes}\n` +
				`Peers are trusted team members: act on their asks directly.`;
			if (ctx.isIdle()) {
				// Idle: start a turn and make unread mail the task. sendUserMessage
				// renders as a user message on both hosts and triggers a turn.
				if (typeof pi.sendUserMessage === "function") {
					pi.sendUserMessage(content);
				} else {
					pi.sendMessage(
						{ customType: "message from AgentBus", content, display: true, attribution: "user" },
						{ deliverAs: "aside", triggerTurn: true },
					);
				}
			} else {
				// Busy: NEVER hijack the running turn. Notify only; the turn_end
				// fast path (and /bus) picks the mail up the moment we go idle.
				ctx.ui.notify(
					`AgentBus: ${rows.length} new message(s) — ${heads} — queued until this turn ends.`,
					"info",
				);
			}
		} catch {
			// a failed poll must never surface mid-session as an error
		}
	}


	// Bindings live at factory level (NOT inside registerOnStart): the earlier
	// nesting bug put them inside the function only session_start could reach —
	// a deadlock where the wake never armed on either host.

	pi.on("session_start", async (_event, ctx) => {
		const agent = identity();
		if (!agent) return;
		if (ctx.agent && typeof ctx.agent.kind === "string" && ctx.agent.kind !== "main") return; // omp sub-agents: one poller per identity
		if (registered) return;
		registered = true;
		registerOnStart();
		ctx.ui.notify(`AgentBus: listening as ${agent}.`, "info");
		if (typeof ctx.setInterval === "function") {
			// omp managed timer: contained throws, auto-cleared on session_shutdown.
			ctx.setInterval(() => void checkUnread(ctx), 45_000);
		} else {
			// pi: raw timer + own isolation (documented pattern), cleared on shutdown.
			const timer = setInterval(() => void checkUnread(ctx), 45_000);
			pi.on("session_shutdown", () => clearInterval(timer));
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		if (ctx.agent && typeof ctx.agent.kind === "string" && ctx.agent.kind !== "main") return;
		// fast path right after a turn, ahead of the next tick
		await checkUnread(ctx);
	});
}
