import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * Lazy skill index (idea from Perplexity's "intelligence architecture" post: defer context, hierarchical skills).
 *
 * Pi normally puts every skill's name + description + path into the system prompt of every session.
 * This replaces that block with a compact index (skills sharing a prefix, e.g. scout-*, are one grouped line)
 * and a `load_skill` tool that returns a skill's full SKILL.md, or a group's member list, only when needed.
 * /skill:<name> commands are unaffected. Toggle with /skillindex on|off, show sizes with /skillindex.
 */

type SkillLite = { name: string; description: string; filePath: string; baseDir: string };

const MAX_CONTEXT = Number(process.env.PI_SKILLINDEX_MAX_CONTEXT ?? "200000"); // only use the index for models with a window up to this
const GROUP_MIN = 3;
const SNIPPET = 90;

const firstSentence = (d: string, max: number) => {
	const one = d.replace(/\s+/g, " ").trim();
	const cut = one.split(/(?<=[.!?])\s/)[0] ?? one;
	return cut.length > max ? cut.slice(0, max - 1).trimEnd() + "…" : cut;
};
const groupKey = (name: string) => name.split("-")[0];

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let skills = new Map<string, SkillLite>();
	let stats = { skills: 0, groups: 0, before: 0, after: 0 };

	function buildIndex(list: SkillLite[]) {
		const byKey = new Map<string, SkillLite[]>();
		for (const s of list) byKey.set(groupKey(s.name), [...(byKey.get(groupKey(s.name)) ?? []), s]);
		const lines: string[] = [];
		let groups = 0;
		for (const [key, members] of byKey) {
			if (members.length >= GROUP_MIN) {
				groups++;
				const rest = members.map((m) => (m.name.startsWith(key + "-") ? m.name.slice(key.length + 1) : m.name));
				lines.push(`- ${key}-* (${members.length}): ${rest.join(", ")}  [load_skill "${key}" lists them with descriptions]`);
			} else {
				for (const m of members) lines.push(`- ${m.name}: ${firstSentence(m.description, SNIPPET)}`);
			}
		}
		return { text: lines.join("\n"), groups };
	}

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled) return;
		const opts: any = event.systemPromptOptions;
		const list: any[] = (opts.skills ?? []).filter((s: any) => !s.disableModelInvocation);
		if (!list.length) return;
		skills = new Map(list.map((s) => [s.name, { name: s.name, description: s.description, filePath: s.filePath, baseDir: s.baseDir }]));
		const win = (ctx.model as any)?.contextWindow;
		if (!(typeof win === "number" && win <= MAX_CONTEXT)) {
			stats = { skills: list.length, groups: 0, before: 0, after: 0 };
			return; // large-window model: keep Pi's normal skills block
		}
		const { text, groups } = buildIndex([...skills.values()]);
		const before = list.reduce((n, s) => n + s.name.length + s.description.length + s.filePath.length + 60, 0);
		const body =
			"Skills are NOT loaded. Before starting a task that matches an entry below, call load_skill with its name " +
			"(a group name such as scout lists that group's skills) and follow the returned instructions.\n" + text;
		stats = { skills: list.length, groups, before, after: body.length };
		try { writeFileSync(join(homedir(), ".pi", "agent", "skill-index.stats.json"), JSON.stringify(stats)); } catch {}
		const full: string = event.systemPrompt;
		const block = /\n*The following skills provide specialized instructions[\s\S]*?<\/available_skills>/;
		if (!block.test(full)) return;
		// Returning systemPrompt replaces the prompt for the run; the text is identical every turn, so the prompt cache stays valid.
		return { systemPrompt: full.replace(block, "") + `\n\n<skill_index>\n${body}\n</skill_index>` };
	});

	pi.registerTool({
		name: "load_skill",
		label: "Load Skill",
		description: "Load the full instructions of a skill from the skill index, or list the skills of a group.",
		promptSnippet: "Load a skill's full instructions (or a skill group's members) listed in <skill_index>",
		promptGuidelines: [
			"Use load_skill before starting any task that matches an entry in <skill_index>; do not guess a skill's contents.",
		],
		parameters: Type.Object({ name: Type.String({ description: "Skill name, or a group name like 'scout'" }) }),
		executionMode: "sequential",
		async execute(_id, params) {
			const key = params.name.trim().replace(/-\*$/, "");
			const exact = skills.get(key);
			if (exact) {
				const raw = await readFile(exact.filePath, "utf8");
				const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, "");
				return {
					content: [{ type: "text", text: `# Skill: ${exact.name}\nSkill directory: ${exact.baseDir} (resolve relative paths against it)\n\n${body}` }],
					details: { name: exact.name, chars: body.length },
				};
			}
			const members = [...skills.values()].filter((s) => groupKey(s.name) === key);
			if (members.length) {
				const text = members.map((m) => `- ${m.name}: ${m.description.replace(/\s+/g, " ").trim()}`).join("\n");
				return { content: [{ type: "text", text: `Skills in group "${key}":\n${text}\n\nCall load_skill with one of these names.` }], details: { group: key } };
			}
			return {
				content: [{ type: "text", text: `No skill or group named "${params.name}". Known: ${[...skills.keys()].join(", ")}` }],
				details: {},
				isError: true,
			};
		},
	});

	pi.registerCommand("skillindex", {
		description: "Lazy skill index: /skillindex [on|off]",
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "on" || a === "off") enabled = a === "on";
			const save = stats.before ? Math.round((1 - stats.after / stats.before) * 100) : 0;
			ctx.ui.notify(
				`Skill index ${enabled ? "on" : "off"} (only for models with a context window <= ${MAX_CONTEXT}): ${stats.before ? "" : "inactive for the current model; "}${stats.skills} skills, ${stats.groups} groups, ~${stats.before} → ${stats.after} chars always-loaded (-${save}%)` +
					(a ? " (applies from the next prompt)" : ""),
				"info",
			);
		},
	});
}
