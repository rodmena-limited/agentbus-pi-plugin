#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (process.env.FAKE_AGENTBUS_LOG) appendFileSync(process.env.FAKE_AGENTBUS_LOG, `${argv.join(" ")}\n`);

interface Row {
	agent_seq: number;
	state: string;
}

const mailbox = (): Row[] => {
	try {
		return JSON.parse(readFileSync(process.env.FAKE_AGENTBUS_MAILBOX ?? "", "utf8"));
	} catch {
		return [];
	}
};

const flag = (name: string): string | undefined => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};

if (argv[0] === "whoami") {
	const unread = mailbox().filter((r) => r.state === "delivered").length;
	console.log(JSON.stringify({ key: { bound_agents: [process.env.AGENTBUS_AGENT], scope: "send" }, unread: { count: unread } }));
} else if (argv[0] === "inbox") {
	let rows = mailbox();
	if (argv.includes("--unread")) rows = rows.filter((r) => r.state === "delivered");
	const cursor = flag("--cursor");
	if (cursor !== undefined) rows = rows.filter((r) => r.agent_seq > Number(cursor));
	rows.sort((a, b) => a.agent_seq - b.agent_seq);
	console.log(JSON.stringify(rows.slice(0, Number(flag("--limit") ?? 50))));
} else {
	process.exit(2);
}
