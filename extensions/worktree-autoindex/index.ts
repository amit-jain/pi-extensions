import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// After a bash call runs `git worktree add`, seed + update that worktree's colgrep index in the
// background via ./autoindex-worktree.sh -> ./seed-worktree-index.sh (log: /tmp/colgrep-autoindex.log).
const HERE = dirname(fileURLToPath(import.meta.url));

export default function (pi: ExtensionAPI) {
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "bash" || event.isError) {
			return;
		}
		const command = String((event.input as { command?: string }).command ?? "");
		if (!/git\b[^\n]*\bworktree\s+add\b/.test(command)) {
			return;
		}
		const child = spawn("bash", [join(HERE, "autoindex-worktree.sh")], {
			cwd: ctx.cwd,
			stdio: ["pipe", "ignore", "ignore"],
			detached: true,
		});
		child.stdin.end(command);
		child.unref();
		ctx.ui.notify("Seeding colgrep index for new worktree (log: /tmp/colgrep-autoindex.log)", "info");
	});
}
