#!/usr/bin/env bun
/**
 * Checks out the two refs into their own worktrees, installs, and builds each side's web app (and
 * optionally the landing) for production with the same bench env. Run once per pair of refs.
 *
 *   bun scripts/bench/prepare.ts [--before origin/main] [--after eui/phase4] [--dir <path>] [--landing] [--skip-install]
 */
import { existsSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { BENCH_API_ORIGIN, BENCH_SYNC_ORIGIN, defaultWorkDir, sideDir } from "./lib/paths"

const { values } = parseArgs({
	options: {
		before: { type: "string", default: "origin/main" },
		after: { type: "string", default: "eui/phase4" },
		dir: { type: "string", default: defaultWorkDir },
		landing: { type: "boolean", default: false },
		"skip-install": { type: "boolean", default: false },
		only: { type: "string" },
	},
})

const repoRoot = path.resolve(import.meta.dirname, "../..")

const run = (cmd: ReadonlyArray<string>, cwd: string, env: Record<string, string> = {}) => {
	console.log(`[prepare] ${path.basename(cwd)}$ ${cmd.join(" ")}`)
	const proc = Bun.spawnSync([...cmd], {
		cwd,
		env: { ...process.env, ...env },
		stdout: "inherit",
		stderr: "inherit",
	})
	if (proc.exitCode !== 0) {
		console.error(`[prepare] failed (${proc.exitCode}): ${cmd.join(" ")} in ${cwd}`)
		process.exit(1)
	}
}

// One env for both builds: self-hosted auth (no Clerk), the API on a fake origin the harness
// answers with page.route, Electric on its own fake origin (the harness answers its shapes), no
// self-telemetry key, no replay, no lab.
const webEnv = {
	VITE_MAPLE_AUTH_MODE: "self_hosted",
	VITE_API_BASE_URL: BENCH_API_ORIGIN,
	VITE_API_PUBLIC_URL: BENCH_API_ORIGIN,
	VITE_ELECTRIC_SYNC_URL: BENCH_SYNC_ORIGIN,
	VITE_INGEST_URL: `${BENCH_API_ORIGIN}/ingest`,
	VITE_MAPLE_SELF_INGEST_URL: `${BENCH_API_ORIGIN}/ingest`,
	VITE_MAPLE_INGEST_KEY: "",
	VITE_MAPLE_REPLAY: "off",
	VITE_COMMIT_SHA: "bench",
	VITE_MAPLE_ENVIRONMENT: "bench",
	VITE_MAPLE_LAB: "off",
	VITE_CLERK_PUBLISHABLE_KEY: "",
	MAPLE_AUTH_MODE: "self_hosted",
	CLERK_PUBLISHABLE_KEY: "",
	PORTLESS_URL: "",
} satisfies Record<string, string>

const sides = [
	{ name: "before", ref: values.before },
	{ name: "after", ref: values.after },
].filter((side) => values.only === undefined || values.only === side.name)

for (const side of sides) {
	const dir = sideDir(values.dir, side.name)
	if (!existsSync(dir)) {
		run(["git", "fetch", "origin", "--quiet"], repoRoot)
		run(["git", "worktree", "add", "--detach", dir, side.ref], repoRoot)
	} else {
		console.log(`[prepare] ${side.name}: reusing ${dir} (checkout ${side.ref})`)
		run(["git", "checkout", "--detach", "--quiet", side.ref], dir)
	}
	if (!values["skip-install"]) run(["bun", "install", "--frozen-lockfile"], dir)
	run(["bun", "run", "build"], path.join(dir, "packages/effect-sdk"))
	run(["bun", "run", "build"], path.join(dir, "packages/browser"))
	run(["bunx", "vite", "build"], path.join(dir, "apps/web"), webEnv)
	if (values.landing) run(["bun", "run", "build"], path.join(dir, "apps/landing"))
	const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim()
	await Bun.write(
		path.join(dir, ".bench-build.json"),
		JSON.stringify({ ref: side.ref, sha, builtAt: new Date().toISOString() }),
	)
	console.log(`[prepare] ${side.name} ready: ${side.ref} @ ${sha}`)
}
