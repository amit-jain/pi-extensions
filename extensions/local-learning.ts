import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Local Learning
 * - Persistent memories are stored only under ~/.pi/agent/local-learning (0700 dir / 0600 files).
 * - The active model is used for extraction; nothing else leaves the machine.
 * - Inferred lessons require explicit approval before being saved.
 */

type Scope = "global" | "project";
type Memory = { id: string; text: string; scope: Scope; created: string; source: "manual" | "learned" };
type Store = { version: 1; memories: Memory[] };

const ROOT = join(homedir(), ".pi", "agent", "local-learning");
const MAX_INJECT = 40;
const CORRECTION_RE =
	/\b(no[,.!]|don'?t|do not|stop|instead|actually|wrong|not what i|i (prefer|want|said)|always|never|please (use|avoid)|remember)\b/i;
const SECRET_RE =
	/(api[_-]?key|secret|password|passwd|token|bearer\s+[a-z0-9._-]{10,}|-----BEGIN|AKIA[0-9A-Z]{16}|sk-[a-z0-9]{20,}|ghp_[a-z0-9]{20,})/i;

const projectId = (cwd: string) => createHash("sha256").update(cwd).digest("hex").slice(0, 16);
const fileFor = (scope: Scope, cwd: string) =>
	scope === "global" ? join(ROOT, "global.json") : join(ROOT, "projects", `${projectId(cwd)}.json`);

async function load(scope: Scope, cwd: string): Promise<Store> {
	try {
		const s = JSON.parse(await readFile(fileFor(scope, cwd), "utf8")) as Store;
		return Array.isArray(s.memories) ? s : { version: 1, memories: [] };
	} catch {
		return { version: 1, memories: [] };
	}
}

async function save(scope: Scope, cwd: string, store: Store) {
	const file = fileFor(scope, cwd);
	await mkdir(join(ROOT, "projects"), { recursive: true, mode: 0o700 });
	await chmod(ROOT, 0o700).catch(() => {});
	const tmp = `${file}.${process.pid}.tmp`;
	const data = scope === "project" ? { ...store, cwd } : store;
	await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
	await rename(tmp, file);
}

async function add(scope: Scope, cwd: string, text: string, source: Memory["source"]) {
	const clean = text.trim().replace(/\s+/g, " ").slice(0, 500);
	if (!clean) throw new Error("Empty memory");
	if (SECRET_RE.test(clean)) throw new Error("Looks like it contains a secret; not saved");
	const store = await load(scope, cwd);
	if (store.memories.some((m) => m.text.toLowerCase() === clean.toLowerCase())) return false;
	store.memories.push({ id: randomUUID().slice(0, 8), text: clean, scope, created: new Date().toISOString(), source });
	await save(scope, cwd, store);
	return true;
}

async function all(cwd: string) {
	return [...(await load("global", cwd)).memories, ...(await load("project", cwd)).memories];
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n")
			: "";

function recentExchange(ctx: ExtensionContext, n = 6): string {
	const msgs = ctx.sessionManager
		.getBranch()
		.filter((e: any) => e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant"))
		.slice(-n);
	return msgs
		.map((e: any) => `${e.message.role === "user" ? "User" : "Assistant"}: ${textOf(e.message.content).slice(0, 2000)}`)
		.filter((l) => l.split(": ")[1]?.trim())
		.join("\n\n");
}

async function extract(ctx: ExtensionContext, transcript: string): Promise<{ text: string; scope: Scope }[]> {
	const model = ctx.model;
	if (!model) return [];
	const prompt = [
		"Extract durable, reusable lessons about the USER's preferences, corrections, or project conventions from this exchange.",
		"Only include things likely to matter in future sessions. Skip one-off task details. Never include secrets, credentials, or personal data.",
		'Reply ONLY with JSON: [{"text": "<imperative one-line rule>", "scope": "global"|"project"}]. Return [] if nothing.',
		"",
		"<exchange>",
		transcript,
		"</exchange>",
	].join("\n");
	const res = await ctx.modelRegistry.complete(
		model,
		{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
		{ sessionId: randomUUID() } as any,
	);
	const out = textOf(res.content);
	const json = out.match(/\[[\s\S]*\]/)?.[0];
	if (!json) return [];
	try {
		return (JSON.parse(json) as any[])
			.filter((x) => typeof x?.text === "string" && x.text.trim())
			.map((x) => ({ text: x.text, scope: x.scope === "global" ? "global" : "project" }) as const)
			.slice(0, 5);
	} catch {
		return [];
	}
}

async function reviewAndSave(ctx: ExtensionContext, candidates: { text: string; scope: Scope }[]) {
	let saved = 0;
	for (const c of candidates) {
		if (SECRET_RE.test(c.text)) continue;
		const choice = await ctx.ui.select(`Learn this? (${c.scope})\n${c.text}`, [
			`Save (${c.scope})`,
			`Save (${c.scope === "global" ? "project" : "global"})`,
			"Skip",
		]);
		if (!choice || choice === "Skip") continue;
		const scope: Scope = choice.includes("global") ? "global" : "project";
		if (await add(scope, ctx.cwd, c.text, "learned")) saved++;
	}
	if (saved) ctx.ui.notify(`Saved ${saved} memory item(s) locally`, "info");
}

export default function (pi: ExtensionAPI) {
	let autoLearn = true;
	let pendingCorrection = false;

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType === "user" && event.prompt && CORRECTION_RE.test(event.prompt)) pendingCorrection = true;
		const mems = (await all(ctx.cwd)).slice(-MAX_INJECT);
		if (!mems.length) return;
		const body = mems.map((m) => `- [${m.scope}] ${m.text}`).join("\n");
		return {
			systemPrompt: `${event.systemPrompt}\n\n<learned_user_preferences>\nFollow these learned preferences unless the user says otherwise:\n${body}\n</learned_user_preferences>`,
		};
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!pendingCorrection || event.aborted || !autoLearn || !ctx.hasUI) return;
		pendingCorrection = false;
		try {
			const candidates = await extract(ctx, recentExchange(ctx));
			if (candidates.length) await reviewAndSave(ctx, candidates);
		} catch (e: any) {
			ctx.ui.notify(`local-learning: ${e.message}`, "warning");
		}
	});

	pi.registerCommand("remember", {
		description: "Save a memory locally: /remember [global] <text> (default: project)",
		handler: async (args, ctx) => {
			const global = /^global\s+/i.test(args);
			const text = args.replace(/^(global|project)\s+/i, "");
			try {
				const ok = await add(global ? "global" : "project", ctx.cwd, text, "manual");
				ctx.ui.notify(ok ? "Remembered (stored locally)" : "Already remembered", "info");
			} catch (e: any) {
				ctx.ui.notify(e.message, "error");
			}
		},
	});

	pi.registerCommand("learn", {
		description: "Extract lessons from recent conversation (with approval)",
		handler: async (_args, ctx) => {
			ctx.ui.notify("Extracting lessons…", "info");
			await reviewAndSave(ctx, await extract(ctx, recentExchange(ctx, 20)));
		},
	});

	pi.registerCommand("memories", {
		description: "List locally stored memories",
		handler: async (_args, ctx) => {
			const mems = await all(ctx.cwd);
			const lines = mems.length
				? mems.map((m) => `${m.id}  [${m.scope}/${m.source}] ${m.text}`).join("\n")
				: "(no memories)";
			await ctx.ui.editor(`Memories — stored in ${ROOT} (read-only view)`, lines);
		},
	});

	pi.registerCommand("forget", {
		description: "Delete a memory: /forget <id> (or no arg to pick)",
		handler: async (args, ctx) => {
			const mems = await all(ctx.cwd);
			let id = args.trim();
			if (!id) {
				const pick = await ctx.ui.select("Forget which?", mems.map((m) => `${m.id}  ${m.text}`));
				id = pick?.split(" ")[0] ?? "";
			}
			for (const scope of ["global", "project"] as Scope[]) {
				const s = await load(scope, ctx.cwd);
				const before = s.memories.length;
				s.memories = s.memories.filter((m) => m.id !== id);
				if (s.memories.length !== before) {
					await save(scope, ctx.cwd, s);
					return ctx.ui.notify(`Forgot ${id}`, "info");
				}
			}
			ctx.ui.notify("Not found", "warning");
		},
	});

	pi.registerCommand("autolearn", {
		description: "Toggle automatic lesson extraction after corrections (on|off)",
		handler: async (args, ctx) => {
			autoLearn = args.trim() ? args.trim() === "on" : !autoLearn;
			ctx.ui.notify(`Auto-learn ${autoLearn ? "on" : "off"}`, "info");
		},
	});
}
