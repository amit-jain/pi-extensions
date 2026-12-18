import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * COW Checkpoint — lightweight replacement for pi-deltabox.
 * - Before each write/edit, the target file is snapshotted once per turn with APFS
 *   clonefile (`cp -c`, instant, no extra disk until changed); falls back to a plain copy.
 * - Before the first bash call in a turn inside a git repo, records `git stash create`
 *   (tracked files only) so shell changes can be inspected/restored by hand.
 * - No whole-repo clone, nothing runs per keystroke, tools are not wrapped.
 * Commands: /cow (list), /cow-diff [id], /cow-undo [id], /cow-clear
 */

const run = promisify(execFile);
const ROOT = join(homedir(), ".pi", "agent", "cow-checkpoints");
const KEEP_DAYS = 60;
// Files that usually hold secrets are never read or copied. Undo is not available for them.
const SECRET_FILE =
	/(^|\/)(\.env(\..+)?|.+\.(pem|key|p12|pfx|jks|keystore|tfstate)|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|\.netrc|\.npmrc|\.pypirc|auth\.json|secrets?\.(json|ya?ml|toml))$/i;
const SECRET_OK = /\.(example|sample|template|dist)$/i;
const isSecretFile = (p: string) => SECRET_FILE.test(p) && !SECRET_OK.test(p);

type Snap = { path: string; existed: boolean; snap?: string };
type Checkpoint = { id: number; turn: number; time: string; files: Snap[]; gitRef?: string; gitCwd?: string };

export default function (pi: ExtensionAPI) {
	let dir = "";
	let cps: Checkpoint[] = [];
	let current: Checkpoint | undefined;
	let turn = 0;

	const manifest = () => join(dir, "manifest.json");
	const persist = () => writeFile(manifest(), JSON.stringify(cps, null, 2), { mode: 0o600 });
	const cp = (): Checkpoint => {
		if (!current) {
			current = { id: cps.length + 1, turn, time: new Date().toISOString(), files: [] };
			cps.push(current);
		}
		return current;
	};

	async function snapshot(abs: string, notify?: (m: string) => void) {
		if (isSecretFile(abs)) {
			notify?.(`cow-checkpoint: not saving a copy of ${abs} (looks like a secrets file), so it cannot be undone`);
			return;
		}
		const c = cp();
		if (c.files.some((f) => f.path === abs)) return;
		let existed = true;
		try { if (!(await stat(abs)).isFile()) return; } catch { existed = false; }
		const s: Snap = { path: abs, existed };
		if (existed) {
			const dst = join(dir, String(c.id), abs);
			await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
			try { await run("cp", ["-c", abs, dst]); } catch { await copyFile(abs, dst); }
			s.snap = dst;
		}
		c.files.push(s);
		await persist();
	}

	pi.on("session_start", async (_e, ctx) => {
		dir = join(ROOT, ctx.sessionManager.getSessionId());
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(ROOT, 0o700).catch(() => {});
		await chmod(dir, 0o700).catch(() => {});
		try { cps = JSON.parse(await readFile(manifest(), "utf8")); } catch { cps = []; }
		// prune old sessions
		const cutoff = Date.now() - KEEP_DAYS * 86400_000;
		for (const d of await readdir(ROOT).catch(() => [] as string[])) {
			const p = join(ROOT, d);
			try { if ((await stat(p)).mtimeMs < cutoff) await rm(p, { recursive: true, force: true }); } catch {}
		}
	});

	pi.on("turn_start", async (e) => { turn = e.turnIndex; current = undefined; });

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName === "write" || event.toolName === "edit") {
				const p = String((event.input as { path?: string }).path ?? "");
				if (p) await snapshot(isAbsolute(p) ? p : resolve(ctx.cwd, p), (m) => ctx.ui.notify(m, "warning"));
			} else if (event.toolName === "bash") {
				const c = cp();
				if (c.gitRef === undefined) {
					try {
						const { stdout } = await run("git", ["stash", "create"], { cwd: ctx.cwd });
						const ref = stdout.trim() || (await run("git", ["rev-parse", "HEAD"], { cwd: ctx.cwd })).stdout.trim();
						c.gitRef = ref; c.gitCwd = ctx.cwd;
					} catch { c.gitRef = ""; }
					await persist();
				}
			}
		} catch (err) {
			ctx.ui.notify(`cow-checkpoint: snapshot failed (${(err as Error).message}) — tool not blocked`, "warning");
		}
		return undefined;
	});

	const pick = (args: string) => {
		const n = Number(args.trim()) || cps.filter((c) => c.files.length || c.gitRef).at(-1)?.id;
		return n ? cps.find((c) => c.id === n) : undefined;
	};

	pi.registerCommand("cow", {
		description: "List COW checkpoints of this session",
		handler: async (_a, ctx: ExtensionContext) => {
			const rows = cps.filter((c) => c.files.length || c.gitRef).map((c) =>
				`#${c.id}  turn ${c.turn}  ${c.time}\n` +
				c.files.map((f) => `    ${f.existed ? "M" : "A"} ${f.path}`).join("\n") +
				(c.gitRef ? `\n    bash: git ref ${c.gitRef} (${c.gitCwd})  →  git -C ${c.gitCwd} diff ${c.gitRef}` : ""));
			await ctx.ui.editor(`COW checkpoints — ${dir}`, rows.join("\n\n") || "(no checkpoints yet)");
		},
	});

	pi.registerCommand("cow-diff", {
		description: "Diff files of a checkpoint against now: /cow-diff [id] (default: latest)",
		handler: async (args, ctx) => {
			const c = pick(args); if (!c) return ctx.ui.notify("No such checkpoint", "warning");
			let out = "";
			for (const f of c.files) {
				try { await run("diff", ["-u", f.snap ?? "/dev/null", f.path]); out += `= ${f.path} (unchanged)\n`; }
				catch (e) { out += ((e as { stdout?: string }).stdout ?? `! ${f.path}: ${(e as Error).message}`) + "\n"; }
			}
			if (c.gitRef) {
				try { out += (await run("git", ["diff", c.gitRef], { cwd: c.gitCwd!, maxBuffer: 32 << 20 })).stdout; } catch {}
			}
			await ctx.ui.editor(`Diff since checkpoint #${c.id}`, out || "(no changes)");
		},
	});

	pi.registerCommand("cow-undo", {
		description: "Restore write/edit files to their state at checkpoint [id] (default: latest)",
		handler: async (args, ctx) => {
			const c = pick(args); if (!c) return ctx.ui.notify("No such checkpoint", "warning");
			// earliest snapshot of each file from checkpoint c onwards = state before c
			const restore = new Map<string, Snap>();
			for (const k of cps.filter((x) => x.id >= c.id)) for (const f of k.files) if (!restore.has(f.path)) restore.set(f.path, f);
			if (!restore.size) return ctx.ui.notify("Nothing to restore (bash changes: see /cow for git ref)", "info");
			const ok = await ctx.ui.confirm(`Restore ${restore.size} file(s) to before checkpoint #${c.id}?`, [...restore.keys()].join("\n"));
			if (!ok) return;
			for (const f of restore.values()) {
				if (f.existed && f.snap) { await mkdir(dirname(f.path), { recursive: true }); await copyFile(f.snap, f.path); }
				else await unlink(f.path).catch(() => {});
			}
			ctx.ui.notify(`Restored ${restore.size} file(s)` + (c.gitRef ? `; bash changes not restored (git ref ${c.gitRef})` : ""), "info");
		},
	});

	pi.registerCommand("cow-clear", {
		description: "Delete all COW checkpoints of this session",
		handler: async (_a, ctx) => {
			await rm(dir, { recursive: true, force: true }); await mkdir(dir, { recursive: true, mode: 0o700 });
			cps = []; current = undefined; ctx.ui.notify("COW checkpoints cleared", "info");
		},
	});
}
