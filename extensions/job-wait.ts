import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdtempSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { truncateTail, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * Cache-aware long-running commands (idea from Perplexity's harness: poll just under the prompt-cache TTL).
 *
 * The bash tool blocks until the command ends. If that takes longer than the model provider's prompt-cache
 * lifetime (Claude: 5 min), the whole conversation prefix is re-processed at full price on the next request.
 * job_start runs a command in the background; job_wait blocks for at most ~240 s and then returns, which makes the
 * model send another request before the cache expires. Output is kept in a temp file and the tail is returned.
 * Env: PI_JOBWAIT_SECONDS (default 240, max 280).
 */

type Proc = { id: string; command: string; child: ChildProcess; file: string; out: WriteStream; started: number; exit?: { code: number | null; signal: string | null }; tail: string };

const DEFAULT_WAIT = Math.min(Number(process.env.PI_JOBWAIT_SECONDS ?? "240") || 240, 280);
const TAIL_KEEP = 200_000;

export default function (pi: ExtensionAPI) {
	const procs = new Map<string, Proc>();
	let counter = 0;
	let dir: string | undefined;

	const killAll = () => {
		for (const p of procs.values()) {
			if (p.exit) continue;
			try {
				process.kill(-p.child.pid!, "SIGTERM");
			} catch {}
		}
	};
	pi.on("session_shutdown", () => killAll());

	const report = (p: Proc, note: string) => {
		const t = truncateTail(p.tail, { maxLines: 150, maxBytes: 20_000 });
		const status = p.exit ? `exited code=${p.exit.code ?? "null"}${p.exit.signal ? ` signal=${p.exit.signal}` : ""}` : "still running";
		const secs = Math.round((Date.now() - p.started) / 1000);
		return [
			`[${p.id}] ${status} after ${secs}s — ${p.command.slice(0, 120)}`,
			note,
			`Full output: ${p.file}${t.truncated ? " (tail shown below)" : ""}`,
			"",
			t.content || "(no output yet)",
		].join("\n");
	};

	pi.registerTool({
		name: "job_start",
		label: "Start Background Command",
		description: "Start a shell command in the background and return an id immediately. Use job_wait to follow it.",
		promptSnippet: "Start a long-running shell command in the background (then follow it with job_wait)",
		promptGuidelines: [
			"Use job_start and job_wait instead of bash for commands expected to take more than a minute (builds, test suites, deploys, long scripts): job_wait returns before the model's prompt cache expires and keeps the conversation cheap.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run (bash -lc)" }),
			cwd: Type.Optional(Type.String({ description: "Working directory (default: current)" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			dir ??= mkdtempSync(join(tmpdir(), "pi-job-"));
			const id = `job${++counter}`;
			const file = join(dir, `${id}.log`);
			const out = createWriteStream(file, { mode: 0o600 });
			const child = spawn("bash", ["-lc", params.command], { cwd: params.cwd ?? ctx.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
			const p: Proc = { id, command: params.command, child, file, out, started: Date.now(), tail: "" };
			const sink = (b: Buffer) => {
				out.write(b);
				p.tail = (p.tail + b.toString("utf8")).slice(-TAIL_KEEP);
			};
			child.stdout!.on("data", sink);
			child.stderr!.on("data", sink);
			child.on("error", (e) => {
				sink(Buffer.from(`spawn error: ${e.message}\n`));
				p.exit = { code: 127, signal: null };
			});
			child.on("close", (code, signal) => {
				p.exit = { code, signal };
				out.end();
			});
			procs.set(id, p);
			return { content: [{ type: "text", text: `Started ${id}. Call job_wait with id "${id}" to follow it.\nOutput file: ${file}` }], details: { id, file } };
		},
	});

	pi.registerTool({
		name: "job_wait",
		label: "Wait For Background Command",
		description: `Wait up to ${DEFAULT_WAIT}s for a background command; returns when it exits or the wait ends, with the output tail. Call again while it is still running.`,
		parameters: Type.Object({
			id: Type.String({ description: "Id returned by job_start" }),
			seconds: Type.Optional(Type.Number({ description: `Max seconds to wait (default ${DEFAULT_WAIT}, max 280)` })),
			kill: Type.Optional(Type.Boolean({ description: "Stop the command instead of waiting" })),
		}),
		async execute(_id, params, signal) {
			const p = procs.get(params.id);
			if (!p) return { content: [{ type: "text", text: `Unknown id ${params.id}. Known: ${[...procs.keys()].join(", ") || "none"}` }], details: {}, isError: true };
			if (params.kill && !p.exit) {
				try {
					process.kill(-p.child.pid!, "SIGTERM");
				} catch {}
				await new Promise((r) => setTimeout(r, 500));
				return { content: [{ type: "text", text: report(p, "Sent SIGTERM.") }], details: { id: p.id, running: !p.exit } };
			}
			const limit = Math.min(Math.max(params.seconds ?? DEFAULT_WAIT, 1), 280) * 1000;
			if (!p.exit) {
				await new Promise<void>((resolve) => {
					const t = setTimeout(done, limit);
					const poll = setInterval(() => p.exit && done(), 250);
					function done() {
						clearTimeout(t);
						clearInterval(poll);
						signal?.removeEventListener("abort", done);
						resolve();
					}
					signal?.addEventListener("abort", done, { once: true });
				});
			}
			const note = p.exit ? "Finished." : "Still running — call job_wait again to keep following it (this return keeps the prompt cache warm).";
			return { content: [{ type: "text", text: report(p, note) }], details: { id: p.id, running: !p.exit, code: p.exit?.code ?? null } };
		},
	});
}
