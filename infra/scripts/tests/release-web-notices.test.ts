import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../../apps/web/", import.meta.url));
const output = mkdtempSync(join(tmpdir(), "glasshouse-web-notices-"));

beforeAll(() => {
	const build = Bun.spawnSync(
		[
			process.execPath,
			"x",
			"--no-install",
			"vite",
			"build",
			"--outDir",
			output,
			"--emptyOutDir",
		],
		{ cwd: web, timeout: 55_000, killSignal: "SIGKILL" },
	);
	if (!build.success) {
		throw new Error(
			`Vite build failed (${build.signalCode ?? `exit ${build.exitCode}`}):\n${build.stdout.toString()}\n${build.stderr.toString()}`,
		);
	}
}, 60_000);

afterAll(() => rmSync(output, { force: true, recursive: true }));

test("production browser output carries the full installed React DOM notice", () => {
	const notices = join(output, "licenses/bundled.md");
	expect(existsSync(notices)).toBe(true);
	const license = readFileSync(
		join(web, "node_modules/react-dom/LICENSE"),
		"utf8",
	);
	const generated = readFileSync(notices, "utf8");
	expect(generated).toContain("## react-dom - ");
	expect(generated).toContain(license.trim());
});

test.each([
	["lucide.txt", "this permission notice appear in all copies"],
	["feather.txt", "notice shall be included in all"],
])("production browser output preserves the %s icon license", (name, terms) => {
	const notice = join(output, "licenses", name);
	expect(existsSync(notice)).toBe(true);
	const shipped = readFileSync(notice);
	expect(shipped.toString()).toContain(terms);
	expect(shipped.equals(readFileSync(join(web, "public/licenses", name)))).toBe(
		true,
	);
});
