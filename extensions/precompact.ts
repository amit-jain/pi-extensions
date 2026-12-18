import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertToLlm, serializeConversation, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Background pre-compaction (idea from Perplexity's "intelligence architecture" post).
 *
 *  1. When context reaches RATIO (default 70%) of Pi's compaction threshold, snapshot the conversation
 *     and summarise it in the background while the agent keeps working.
 *  2. When Pi actually compacts, hand it that summary and keep every message added since the snapshot
 *     verbatim (firstKeptEntryId moves back to just after the snapshot), so nothing newer is lost.
 *  3. If the summary is not ready yet, wait for it (bounded); on any problem, fall back to Pi's default.
 *
 * Summaries are made by the first available model in SUMMARIZERS via the normal model registry.
 * Log (timings only, no conversation text): ~/.pi/agent/precompact.log
 * Commands: /precompact [on|off|status]
 */

const SUMMARIZERS = [
	["github-copilot", "claude-sonnet-5.5"],
	["github-copilot", "claude-haiku-5.5"],
] as const;
const RATIO = Number(process.env.PI_PRECOMPACT_RATIO ?? "0.7");
const MIN_TOKENS = Number(process.env.PI_PRECOMPACT_MIN_TOKENS ?? "30000");
const WAIT_MS = 120_000;

type Result = { summary: string; usage?: unknown; details: { readFiles: string[]; modifiedFiles: string[] } };
type Job = {
	snapshotId: string;
	prevCompactionId: string | null;
	abort: AbortController;
	promise: Promise<void>;
	result?: Result;
	failed?: boolean;
};

const FORMAT = `## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by the user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Exact names, paths, commands, IDs, error messages needed to continue]`;

const isUserOrAssistant = (e: any) => e?.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant");

function fileOps(messages: any[]) {
	const read = new Set<string>();
	const modified = new Set<string>();
	for (const m of messages) {
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			const p = b?.arguments?.path;
			if (b?.type !== "toolCall" || typeof p !== "string") continue;
			if (b.name === "read") read.add(p);
			else if (b.name === "edit" || b.name === "write") modified.add(p);
		}
	}
	for (const p of modified) read.delete(p);
	return { readFiles: [...read].sort(), modifiedFiles: [...modified].sort() };
}

const lastCompaction = (entries: any[]) => {
	for (let i = entries.length - 1; i >= 0; i--) if (entries[i].type === "compaction") return { entry: entries[i], index: i };
	return undefined;
};

const CACHED_INSTRUCTION = [
	"Stop the task. Do NOT call any tools. Reply with TEXT ONLY.",
	"Write a continuation summary of this entire session so far (including any earlier summary above), so the agent can continue with ONLY this summary plus the most recent messages.",
	"Be specific and compact: exact file paths, identifiers, commands, decisions, open problems. Move finished work to Done, drop obsolete detail. Use exactly this format:",
	FORMAT,
].join("\n");

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let job: Job | undefined;
	let lastRequest: any[] | undefined; // exact messages (incl. system) of the latest model request: shares its prompt cache

	const log = (line: string) => {
		try {
			appendFileSync(join(homedir(), ".pi", "agent", "precompact.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
		} catch {}
	};
	const reset = () => {
		job?.abort.abort();
		job = undefined;
	};

	pi.on("context_with_system", (event: any) => {
		lastRequest = event.messages;
	});

	function pickModel(ctx: any, neededTokens: number) {
		for (const [p, id] of SUMMARIZERS) {
			const m = ctx.modelRegistry.find(p, id);
			if (m && ctx.modelRegistry.hasConfiguredAuth(m) && (m.contextWindow ?? 0) > neededTokens * 1.25 + 20_000) return m;
		}
		return undefined;
	}

	function startJob(ctx: any, turn?: any) {
		const branch = ctx.sessionManager.getBranch() as any[];
		if (!branch.length) return;
		const comp = lastCompaction(branch);
		let start = 0;
		if (comp) {
			const k = branch.findIndex((e) => e.id === comp.entry.firstKeptEntryId);
			start = k >= 0 ? k : comp.index + 1;
		}
		const messages = branch.slice(start).filter((e) => e.type === "message").map((e) => e.message);
		if (messages.length < 4) return;
		const previous: string | undefined = comp?.entry.summary;
		// Cache-sharing route: replay the live request (same model => same cached prefix) + one instruction.
		const lastAssistant = [...(lastRequest ?? [])].reverse().find((m: any) => m.role === "assistant") as any;
		const liveModel = lastAssistant ? ctx.modelRegistry.find(lastAssistant.provider, lastAssistant.model) : undefined;
		const cached = !!(lastRequest && turn && liveModel && ctx.modelRegistry.hasConfiguredAuth(liveModel));
		const conversation = cached ? "" : serializeConversation(convertToLlm(messages));
		const approxTokens = Math.ceil((conversation.length + (previous?.length ?? 0)) / 4);
		const model = cached ? liveModel : pickModel(ctx, approxTokens);
		if (!model) {
			log(`skip: no summarizer fits ~${approxTokens} tokens`);
			return;
		}
		const abort = new AbortController();
		const t0 = Date.now();
		const j: Job = { snapshotId: branch[branch.length - 1].id, prevCompactionId: comp?.entry.id ?? null, abort, promise: Promise.resolve() };
		const prompt = [
			"You are summarising a coding-agent session so the agent can continue with ONLY this summary plus the most recent messages.",
			previous ? "An earlier summary exists. UPDATE it: keep facts that still matter, move finished items to Done, add new progress, drop obsolete detail." : "",
			"Be specific and compact. Preserve exact file paths, identifiers, commands, decisions and open problems. Use exactly this format:",
			FORMAT,
			previous ? `\n<previous-summary>\n${previous}\n</previous-summary>` : "",
			`\n<conversation>\n${conversation}\n</conversation>`,
		].join("\n");
		const request = cached
			? {
					messages: [
						...lastRequest!,
						turn.message,
						...(turn.toolResults ?? []),
						{ role: "user", content: [{ type: "text", text: CACHED_INSTRUCTION }], timestamp: Date.now() },
					],
				}
			: { messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] };
		const options: any = { signal: abort.signal };
		if (cached) options.sessionId = ctx.sessionManager.getSessionId();
		j.promise = (async () => {
			try {
				const res = await ctx.modelRegistry.complete(model, request as any, options);
				const text = (res.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
				if (!text || res.stopReason === "error" || abort.signal.aborted) throw new Error(res.errorMessage ?? "empty summary");
				j.result = { summary: text, usage: res.usage, details: fileOps(messages) };
				const u: any = res.usage ?? {};
				log(`summary ready in ${Date.now() - t0}ms model=${model.id} route=${cached ? "cache-shared" : "separate"} input=${u.input} cacheRead=${u.cacheRead} cacheWrite=${u.cacheWrite} out=${u.output} chars=${text.length}`);
			} catch (e: any) {
				j.failed = true;
				log(`summary failed after ${Date.now() - t0}ms: ${e?.message}`);
			}
			if (ctx.hasUI) ctx.ui.setStatus("precompact", j.result ? "summary ready" : undefined);
		})();
		job = j;
		log(`started: snapshot=${j.snapshotId} ~${approxTokens} tokens model=${model.id}`);
		if (ctx.hasUI) ctx.ui.setStatus("precompact", "summarising…");
	}

	pi.on("turn_end", (event: any, ctx) => {
		try {
			if (!enabled || job) return;
			const comp = (pi.getSettings() as any)?.compaction ?? {};
			if (comp.enabled === false) return;
			const usage = ctx.getContextUsage();
			if (!usage || usage.tokens == null || usage.tokens < MIN_TOKENS) return;
			const threshold = usage.contextWindow - (comp.reserveTokens ?? 16384);
			if (usage.tokens < RATIO * threshold) return;
			startJob(ctx, event);
		} catch (e: any) {
			log(`turn_end error: ${e?.message}`);
		}
	});

	pi.on("session_before_compact", async (event, ctx) => {
		try {
			if (!enabled || !job || event.customInstructions) return;
			const entries = event.branchEntries as any[];
			const j = job;
			const s = entries.findIndex((e) => e.id === j.snapshotId);
			if ((lastCompaction(entries)?.entry.id ?? null) !== j.prevCompactionId || s < 0) {
				log("discard: snapshot not on this branch / compaction changed");
				reset();
				return;
			}
			if (!j.result && !j.failed) {
				if (ctx.hasUI) ctx.ui.notify("Waiting for background summary…", "info");
				const t0 = Date.now();
				await Promise.race([
					j.promise,
					new Promise((r) => setTimeout(r, WAIT_MS)),
					new Promise((r) => event.signal.addEventListener("abort", r, { once: true })),
				]);
				log(`waited ${Date.now() - t0}ms for summary (ready=${!!j.result})`);
			}
			if (!j.result) return; // Pi's default compaction takes over
			const prep = event.preparation;
			const k = entries.findIndex((e) => e.id === prep.firstKeptEntryId);
			let firstKept = prep.firstKeptEntryId;
			if (k < 0 || k > s + 1) {
				// Pi would drop messages added after the snapshot: keep them verbatim instead
				const next = entries.findIndex((e, i) => i > s && isUserOrAssistant(e));
				if (next < 0) return;
				firstKept = entries[next].id;
			}
			log(`using background summary; firstKept=${firstKept} (pi wanted ${prep.firstKeptEntryId})`);
			return {
				compaction: {
					summary: j.result.summary,
					firstKeptEntryId: firstKept,
					tokensBefore: prep.tokensBefore,
					usage: j.result.usage as any,
					details: j.result.details,
				},
			};
		} catch (e: any) {
			log(`before_compact error: ${e?.message}`);
		}
	});

	pi.on("session_compact", (_e, ctx) => {
		job = undefined;
		if (ctx.hasUI) ctx.ui.setStatus("precompact", undefined);
	});
	pi.on("session_tree", () => reset());
	pi.on("session_shutdown", () => reset());

	pi.registerCommand("precompact", {
		description: "Background pre-compaction: /precompact [on|off|status]",
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "on" || a === "off") {
				enabled = a === "on";
				if (!enabled) reset();
			}
			const state = job ? (job.result ? "summary ready" : job.failed ? "last attempt failed" : "summarising") : "idle";
			ctx.ui.notify(`Pre-compaction ${enabled ? "on" : "off"} (starts at ${Math.round(RATIO * 100)}% of threshold) — ${state}`, "info");
		},
	});
}
