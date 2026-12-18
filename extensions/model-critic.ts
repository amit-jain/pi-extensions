import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * /critic [focus]  — a second model reviews the uncommitted changes (git diff HEAD) and
 * posts findings into the conversation so the working model can act on them.
 * Actor/critic: cheap or fast model does the work, a different model family critiques.
 * Diff is sent only to the critic model's provider (Copilot). Obvious secrets are redacted first.
 */
const CRITICS = [
	["github-copilot", "gemini-4-neon"],
	["github-copilot", "claude-opus-5.5"],
] as const;
const MAX_DIFF = 80_000;
const SECRET_LINE = /(api[_-]?key|secret|password|passwd|token|bearer\s+[a-z0-9._-]{10,}|-----BEGIN|AKIA[0-9A-Z]{16}|sk-[a-z0-9]{20,}|ghp_[a-z0-9]{20,})/i;

const textOf = (c: unknown): string =>
	typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("critic", {
		description: "Have a second model (gemini-4-neon) review uncommitted changes: /critic [focus]",
		handler: async (args, ctx) => {
			const diff = await pi.exec("git", ["diff", "HEAD", "--no-color", "--stat", "-p"], { cwd: ctx.cwd, timeout: 15000 });
			if (diff.code !== 0 || !diff.stdout.trim()) {
				return ctx.ui.notify(diff.code !== 0 ? "Not a git repo (or git failed)" : "No uncommitted changes to review", "warning");
			}
			let body = diff.stdout.split("\n").map((l) => (SECRET_LINE.test(l) ? "[line redacted: looks like a secret]" : l)).join("\n");
			const truncated = body.length > MAX_DIFF;
			if (truncated) body = body.slice(0, MAX_DIFF);

			const branch = ctx.sessionManager.getBranch();
			const lastUser = [...branch].reverse().find((e: any) => e.type === "message" && e.message?.role === "user") as any;
			const task = textOf(lastUser?.message?.content).slice(0, 1500);

			let model: any;
			for (const [p, id] of CRITICS) {
				const m = ctx.modelRegistry.find(p, id);
				if (m && ctx.modelRegistry.hasConfiguredAuth(m)) { model = m; break; }
			}
			if (!model) return ctx.ui.notify("No critic model available", "error");

			ctx.ui.notify(`Critic (${model.id}) reviewing…`, "info");
			const prompt = [
				"You are a strict senior code reviewer. Review the diff below. Report ONLY real problems, most severe first:",
				"bugs, broken edge cases, security issues, missing error handling, missing/weak tests, and anything not matching the task.",
				"For each: file:line, what is wrong, and a concrete fix. If the change looks correct, say so briefly. No praise, no style nitpicks.",
				args.trim() ? `Reviewer focus requested by the user: ${args.trim()}` : "",
				task ? `\nThe task the author was given:\n${task}` : "",
				truncated ? "\n(The diff was truncated; say that coverage is partial.)" : "",
				"\n<diff>\n" + body + "\n</diff>",
			].join("\n");
			try {
				const res = await ctx.modelRegistry.complete(
					model,
					{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
					{ sessionId: randomUUID() } as any,
				);
				const review = textOf(res.content).trim() || "(critic returned nothing)";
				pi.sendMessage({ customType: "critic", content: `Critic review by ${model.id}:\n\n${review}`, display: true });
				ctx.ui.notify("Critic review added to the conversation", "info");
			} catch (e: any) {
				ctx.ui.notify(`Critic failed: ${e.message}`, "error");
			}
		},
	});
}
