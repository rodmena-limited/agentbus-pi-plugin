import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import agentbusExt from "../worker.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

const ENV_KEYS = ["PATH", "XDG_STATE_HOME", "AGENTBUS_AGENT", "FAKE_AGENTBUS_MAILBOX", "FAKE_AGENTBUS_LOG", "AGENTBUS_WAKE"] as const;
const savedEnv: Record<string, string | undefined> = {};

let dir = "";
let now = 0;
let idle = true;
let notes: Array<[string, string]> = [];
let mailbox: Array<Record<string, unknown>> = [];

const ctx = {
	isIdle: () => idle,
	ui: { notify: (m: string, l: string) => void notes.push([l, m]) },
	agent: { kind: "main" },
	setInterval: () => {},
};

const id = (seq: number): string => "01TEST" + String(seq).padStart(20, "0");

function row(seq: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { agent_seq: seq, delivery_id: id(seq), subject: "s" + seq, state: "delivered", direction: "bus", sender_display: "peer", your_role: "to", ...extra };
}

function setMailbox(rows: Array<Record<string, unknown>>): void {
	mailbox = rows;
	writeFileSync(join(dir, "mailbox.json"), JSON.stringify(mailbox));
}

const addRow = (seq: number): void => setMailbox([...mailbox, row(seq)]);

function tick(ms = 11_000): void {
	now += ms;
	setSystemTime(new Date(now));
}

const stateDir = (): string => join(dir, "state", "agentbus-pi");
const stateFile = (): string => join(stateDir(), "test-agent.json");
const logLines = (): string[] => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean) : []);
const inboxCalls = (): number => logLines().filter((l) => l.startsWith("inbox")).length;
const idsIn = (text: string): string[] => text.match(/01TEST\d{20}/g) ?? [];
const notesMatching = (level: string, text: string): number => notes.filter(([l, m]) => l === level && m.includes(text)).length;

function instance() {
	const handlers: Record<string, Handler> = {};
	const injected: string[] = [];
	agentbusExt({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: Handler) => void (handlers[event] = handler),
		sendMessage: (message: Record<string, unknown>) => void injected.push(String(message.content)),
		sendUserMessage: (text: string) => void injected.push(text),
	});
	return {
		injected,
		start: () => handlers.session_start({}, ctx),
		poll: () => handlers.turn_end({}, ctx),
	};
}

beforeEach(() => {
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	dir = mkdtempSync(join(tmpdir(), "agentbus-wake-"));
	mkdirSync(join(dir, "bin"));
	copyFileSync(join(import.meta.dir, "fake-agentbus.ts"), join(dir, "bin", "agentbus"));
	chmodSync(join(dir, "bin", "agentbus"), 0o755);
	process.env.PATH = `${join(dir, "bin")}:${savedEnv.PATH}`;
	process.env.XDG_STATE_HOME = join(dir, "state");
	process.env.AGENTBUS_AGENT = "test-agent";
	process.env.FAKE_AGENTBUS_MAILBOX = join(dir, "mailbox.json");
	process.env.FAKE_AGENTBUS_LOG = join(dir, "calls.log");
	delete process.env.AGENTBUS_WAKE;
	idle = true;
	notes = [];
	setMailbox([]);
	now = Date.now();
	setSystemTime(new Date(now));
});

afterEach(() => {
	setSystemTime();
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	rmSync(dir, { recursive: true, force: true });
});

test("R1: a restarted instance re-injects nothing", async () => {
	setMailbox([row(1), row(2), row(3)]);
	const a = instance();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	expect(idsIn(a.injected[0])).toEqual([id(1), id(2), id(3)]);
	const b = instance();
	await b.start();
	tick();
	await b.poll();
	expect(inboxCalls()).toBe(2);
	expect(b.injected).toHaveLength(0);
});

test("R2: a backlog above 20 is skipped with one notification", async () => {
	setMailbox(Array.from({ length: 500 }, (_, i) => row(i + 1)));
	const a = instance();
	await a.poll();
	expect(a.injected).toHaveLength(0);
	expect(notes.filter(([l]) => l === "warning")).toHaveLength(1);
	expect(notesMatching("warning", "500 unread")).toBe(1);
	expect(JSON.parse(readFileSync(stateFile(), "utf8")).cursor).toBe(500);
	addRow(501);
	tick();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	expect(idsIn(a.injected[0])).toEqual([id(501)]);
}, 20_000);

test("R3: at most 5 per wake, oldest first", async () => {
	setMailbox(Array.from({ length: 7 }, (_, i) => row(i + 1)));
	const a = instance();
	await a.poll();
	expect(idsIn(a.injected[0])).toEqual([1, 2, 3, 4, 5].map(id));
	expect(a.injected[0]).toContain("2 more queued");
	tick();
	await a.poll();
	expect(a.injected).toHaveLength(2);
	expect(idsIn(a.injected[1])).toEqual([id(6), id(7)]);
	expect(a.injected[1]).not.toContain("more queued");
});

test("R4: a 5-message digest stays within 1,500 characters", async () => {
	setMailbox(Array.from({ length: 5 }, (_, i) => row(i + 1, { sender_display: "x".repeat(80), subject: "y".repeat(120) })));
	const a = instance();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	console.log(`R4 digest length: ${a.injected[0].length}`);
	expect(a.injected[0].length).toBeLessThanOrEqual(1500);
	expect(a.injected[0].split("call agentbus_show")).toHaveLength(2);
	expect(idsIn(a.injected[0])).toHaveLength(5);
});

test("R5: at most 12 wakes per rolling hour, then held until the window frees", async () => {
	const a = instance();
	for (let seq = 1; seq <= 13; seq++) {
		addRow(seq);
		tick();
		await a.poll();
	}
	expect(a.injected).toHaveLength(12);
	expect(notesMatching("warning", "wake paused")).toBe(1);
	tick(61 * 60_000);
	await a.poll();
	expect(a.injected).toHaveLength(13);
	expect(idsIn(a.injected[12])).toEqual([id(13)]);
	expect(notesMatching("warning", "wake paused")).toBe(1);
}, 20_000);

test("R6: busy sessions get one notification per new highest seq and no injection", async () => {
	const busy = "queued until this turn ends";
	idle = false;
	setMailbox([row(1), row(2)]);
	const a = instance();
	for (let i = 0; i < 3; i++) {
		tick();
		await a.poll();
	}
	expect(a.injected).toHaveLength(0);
	expect(notesMatching("info", busy)).toBe(1);
	addRow(3);
	tick();
	await a.poll();
	expect(notesMatching("info", busy)).toBe(2);
	idle = true;
	tick();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	expect(idsIn(a.injected[0])).toEqual([id(1), id(2), id(3)]);
});

test("R7: two concurrent sessions hand a message over once", async () => {
	setMailbox([row(1), row(2)]);
	const a = instance();
	const b = instance();
	await Promise.all([a.poll(), b.poll()]);
	expect(a.injected.length + b.injected.length).toBe(1);
	expect(existsSync(`${stateFile()}.lock`)).toBe(false);
});

test("R8: a corrupt state file is reset with one warning and rewritten", async () => {
	mkdirSync(stateDir(), { recursive: true });
	writeFileSync(stateFile(), "{not json");
	setMailbox([row(1), row(2)]);
	const a = instance();
	await a.poll();
	expect(notesMatching("warning", "unreadable")).toBe(1);
	expect(a.injected).toHaveLength(1);
	expect(JSON.parse(readFileSync(stateFile(), "utf8")).cursor).toBe(2);
	tick();
	await a.poll();
	expect(notesMatching("warning", "unreadable")).toBe(1);
});

test("R9: AGENTBUS_WAKE=off never polls or injects", async () => {
	process.env.AGENTBUS_WAKE = "off";
	setMailbox([row(1)]);
	const a = instance();
	await a.start();
	tick();
	await a.poll();
	expect(logLines().some((l) => l.startsWith("whoami"))).toBe(true);
	expect(inboxCalls()).toBe(0);
	expect(a.injected).toHaveLength(0);
	expect(notesMatching("info", "automatic wake off")).toBe(1);
});

test("R10: turn_end polls at most once per 10 s", async () => {
	setMailbox([row(1)]);
	const a = instance();
	await a.poll();
	tick(1_000);
	await a.poll();
	expect(inboxCalls()).toBe(1);
	tick(10_000);
	await a.poll();
	expect(inboxCalls()).toBe(2);
});

test("R11: a failed cursor write after the inbox read blocks the injection", async () => {
	setMailbox([row(1)]);
	const a = instance();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	mkdirSync(`${stateFile()}.${process.pid}.tmp`);
	addRow(2);
	tick();
	await a.poll();
	expect(inboxCalls()).toBe(2);
	expect(a.injected).toHaveLength(1);
	expect(notesMatching("error", "could not save wake state")).toBe(1);
	expect(JSON.parse(readFileSync(stateFile(), "utf8")).cursor).toBe(1);
});

test("R11: a read-only state directory blocks the injection", async () => {
	setMailbox([row(1)]);
	const a = instance();
	await a.poll();
	expect(a.injected).toHaveLength(1);
	chmodSync(stateDir(), 0o500);
	try {
		addRow(2);
		tick();
		await a.poll();
		expect(a.injected).toHaveLength(1);
		expect(notesMatching("error", "could not save wake state")).toBe(1);
	} finally {
		chmodSync(stateDir(), 0o700);
	}
});
