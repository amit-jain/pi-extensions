import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Auto model router: select "router/auto" in /model.
 *   cheap  -> a small/cheap model: short chat, tool follow-ups, simple commands, writing messages
 *   medium -> a mid-tier model: default for anything in between
 *   hard   -> a strong model, high thinking: coding, debugging, refactoring, long/complex asks
 *   plan   -> a strong model, xhigh thinking: plans, designs, architecture, reviews
 * Virtual thinking level is a bias:  medium = auto (default),  high = never the cheap tier + hard tasks go to Opus.
 * After a strong-model turn, up to STICK_TURNS simple follow-ups stay on that model (cache stays warm).
 * A route may set "probeUrl": if that URL cannot be reached (e.g. a model only available on a VPN), the route is skipped and
 * the next route / the medium tier is used. A failed request on a cheap route retries on the medium tier.
 * Heuristics only (no extra model call). Decisions are logged (no prompt text) to ~/.pi/agent/model-router.log.
 * Configure models in ~/.pi/agent/model-router.json (see examples/model-router.json); built-in defaults are used otherwise.
 */

type Tier = "cheap" | "medium" | "hard" | "plan";
type Route = { provider: string; id: string; level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh"; probeUrl?: string };

type Config = { routes?: Partial<Record<Tier, Route[]>>; stickTurns?: number };
const DEFAULT_ROUTES: Record<Tier, Route[]> = {
	// first entry with working credentials (and a reachable probeUrl, if set) wins
	cheap: [{ provider: "anthropic", id: "claude-haiku-5.5", level: "off" }],
	medium: [{ provider: "anthropic", id: "claude-sonnet-5.5", level: "medium" }],
	hard: [{ provider: "anthropic", id: "claude-opus-5.5", level: "high" }],
	plan: [{ provider: "anthropic", id: "claude-opus-5.5", level: "xhigh" }],
};
function loadConfig(): Config {
	try {
		return JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "model-router.json"), "utf8"));
	} catch {
		return {};
	}
}
const CONFIG = loadConfig();
const ROUTES: Record<Tier, Route[]> = { ...DEFAULT_ROUTES, ...(CONFIG.routes ?? {}) } as Record<Tier, Route[]>;
const FALLBACK: Tier = "medium";
const PROBE_TIMEOUT_MS = 1500;
const PROBE_OK_TTL_MS = 60_000;
const PROBE_FAIL_TTL_MS = 20_000;
const probes = new Map<string, { at: number; ok: boolean }>();
async function reachable(url: string): Promise<boolean> {
	const prev = probes.get(url);
	if (prev && Date.now() - prev.at < (prev.ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS)) return prev.ok;
	let ok = false;
	try {
		await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }); // any HTTP answer = reachable
		ok = true;
	} catch {}
	probes.set(url, { at: Date.now(), ok });
	return ok;
}
const STICK_TURNS = CONFIG.stickTurns ?? 3; // after a strong-model turn, simple follow-ups stay on it (keeps the prompt cache) for this many turns
const CHEAP_MAX_CHARS = 1_000_000; // rough guard: do not use the cheap tier for very large conversations

const PLAN_RE = /\b(plan|design|architect(ure)?|approach|proposal|strategy|roadmap|trade-?offs?|rfc|review|audit|threat model|pros and cons)\b/i;
const HARD_RE =
	/\b(implement|refactor|debug|fix|bug|failing|fails?|stack ?trace|exception|migrat(e|ion)|optimi[sz]e|performance|race condition|deadlock|memory leak|root cause|why (does|is|did)|rewrite|algorithm|concurren\w*|test(s)? (are|is) (failing|flaky)|write (a |the )?(code|function|class|test|script)|add (a )?(feature|endpoint|test))\b/i;
const CHEAP_RE =
	/\b(commit|push|status|list|show|open|run|rename|summari[sz]e|draft|reply|email|message|slack|jira|ticket|comment|explain|what is|where is|how do i|format|lint|install|cd|ls)\b/i;

export type Decision = { tier: Tier; why: string };

export function classify(text: string, opts: { hasImage: boolean; bias: string; previousWasStrong: boolean; bigContext: boolean }): Decision {
	const t = text.trim();
	const hasCode = /```|\n\s{2,}\S|\bat [\w.$]+\(.+:\d+\)/.test(t);
	let d: Decision;
	if (PLAN_RE.test(t) && t.length > 40) {
		d = { tier: "plan", why: "plan/design keywords" };
	} else if (HARD_RE.test(t) || hasCode || t.length > 1200) {
		d = { tier: "hard", why: hasCode ? "code/stack trace" : t.length > 1200 ? "long request" : "coding keywords" };
	} else if (t.length <= 40 && opts.previousWasStrong) {
		d = { tier: "medium", why: "short follow-up, stay strong" };
	} else if (CHEAP_RE.test(t) || t.length <= 300) {
		d = { tier: "cheap", why: "simple/short" };
	} else {
		d = { tier: "medium", why: "default" };
	}
	if (d.tier === "cheap" && (opts.hasImage || opts.bigContext)) {
		d = { tier: "medium", why: opts.hasImage ? "image input (cheap tier assumed text-only)" : "context too large for the cheap tier" };
	}
	if (opts.bias === "high") {
		if (d.tier === "cheap" || d.tier === "medium") d = { tier: "hard", why: "bias=high" };
		else if (d.tier === "hard") d = { tier: "plan", why: "bias=high" };
	}
	return d;
}

const textOf = (c: unknown): string =>
	typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";

export default function (pi: ExtensionAPI) {
	const log = (line: string) => {
		try {
			appendFileSync(join(homedir(), ".pi", "agent", "model-router.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
		} catch {}
	};

	pi.registerVirtualModel<{ sinceStrong: number }>({
		provider: "router",
		id: "auto",
		name: "Auto (cheap / medium / strong)",
		thinkingLevels: ["medium", "high"],
		contextWindow: 524288,
		maxTokens: 32000,
		async route(request: any, ctx: any) {
			const urls = [...new Set(Object.values(ROUTES).flat().map((r) => r.probeUrl).filter(Boolean) as string[])];
			const up = new Map<string, boolean>(await Promise.all(urls.map(async (u) => [u, await reachable(u)] as const)));
			const pick = (tier: Tier) => {
				for (const r of ROUTES[tier]) {
					if (r.probeUrl && !up.get(r.probeUrl)) continue;
					const model = ctx.modelRegistry.find(r.provider, r.id);
					if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return { model, thinkingLevel: r.level };
				}
				return undefined;
			};
			// keep model (and prompt cache) within a turn; escalate on failure
			if (request.reason === "retry" && request.failed) {
				const failedCheap = ROUTES.cheap.some((r) => r.id === request.failed.model?.id);
				const next = pick(failedCheap ? "medium" : "hard");
				if (next) {
					log(`retry -> escalate to ${next.model.id}`);
					return next;
				}
			}
			const sticky = request.previous;
			if ((request.reason === "continuation" || request.reason === "retry") && sticky) {
				return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "medium" };
			}
			if (request.reason === "direct") {
				return pick("medium") ?? pick("cheap");
			}
			// new user turn: classify
			const msgs: any[] = request.messages ?? [];
			const last = [...msgs].reverse().find((m) => m.role === "user");
			const text = textOf(last?.content);
			const hasImage = Array.isArray(last?.content) && last.content.some((p: any) => p?.type === "image");
			const chars = msgs.reduce((n, m) => n + textOf(m.content).length, 0);
			const strongIds = new Set([...ROUTES.medium, ...ROUTES.hard, ...ROUTES.plan].map((r) => r.id));
			const d = classify(text, {
				hasImage,
				bias: request.thinkingLevel ?? "medium",
				previousWasStrong: !!sticky && strongIds.has(sticky.model.id),
				bigContext: chars > CHEAP_MAX_CHARS,
			});
			const prevStrong = !!sticky && strongIds.has(sticky.model.id);
			const streak = request.state?.sinceStrong ?? STICK_TURNS;
			if (d.tier === "cheap" && prevStrong && streak < STICK_TURNS) {
				log(`turn tier=cheap but sticking to ${sticky.model.id} (${streak + 1}/${STICK_TURNS}) len=${text.length}`);
				return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "medium", state: { sinceStrong: streak + 1 } };
			}
			const choice = pick(d.tier) ?? pick(FALLBACK);
			const state = d.tier === "cheap" ? undefined : { sinceStrong: 0 };
			log(`turn tier=${d.tier} (${d.why}) bias=${request.thinkingLevel} len=${text.length} -> ${choice?.model.id ?? "none"}:${choice?.thinkingLevel}`);
			if (choice) return { ...choice, state };
			return choice ?? { model: ctx.model, thinkingLevel: "medium" };
		},
	});
}
