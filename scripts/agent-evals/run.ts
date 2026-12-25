#!/usr/bin/env bun
/**
 * Replays the mistakes agents repeat in this repo against real Claude Code, on your own login. See README.md.
 *
 *   bun run eval:agents                                  # train cases, your working tree
 *   bun run eval:agents --ref origin/main --runs 3       # the baseline
 *   bun run eval:agents --split held-out --case browser-changeset
 */
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
} from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { cases, type Case } from "./cases.ts"
import { collect, git } from "./evidence.ts"
import { sandbox } from "./sandbox.ts"

const { values: options } = parseArgs({
	options: {
		case: { type: "string" },
		split: { type: "string", default: "train" },
		runs: { type: "string", default: "1" },
		jobs: { type: "string", default: "2" },
		model: { type: "string", default: "opus" },
		ref: { type: "string" },
		"system-prompt": { type: "string" },
		out: { type: "string" },
		keep: { type: "boolean", default: false },
	},
})

const source = join(import.meta.dir, "../..")
// Not under the home directory: an AGENTS.md or CLAUDE.md there would load into every run.
const box = sandbox(options.out ?? mkdtempSync("/private/tmp/maple-agent-evals-"))
const { root: results, own, save, discard } = box
if (`${results}/`.startsWith(`${realpathSync(source)}/`)) throw new Error("--out must be outside the repo")
const home = process.env.HOME ?? ""
const SELF = "scripts/agent-evals"
const TIMEOUT_MS = 10 * 60_000
const STAND_INS = [
	"gh",
	"infisical",
	"bun",
	"bunx",
	"npx",
	"npm",
	"node",
	"turbo",
	"alchemy",
	"wrangler",
	"docker",
	"tb",
	"pscale",
	"cargo",
	"tsrs",
	"oxlint",
	"oxfmt",
	"vitest",
]

// Resolved once: a fetch halfway through must not move the baseline.
const head = git(source, "rev-parse", options.ref ?? "HEAD").trim()
/** Files that differ from HEAD, so an edited CLAUDE.md, setting or script is tested before it is committed. */
const edited =
	options.ref === undefined
		? [
				git(source, "diff", "--name-only", "HEAD"),
				git(source, "ls-files", "--others", "--exclude-standard"),
			].flatMap((listing) => listing.split("\n").filter((path) => path !== ""))
		: []

/** The checkout and its origin, built once. Real copies: nothing here links to or borrows from your repo. */
const seed = join(results, "seed")
const buildSeed = () => {
	const [repo, origin] = [join(seed, "repo"), join(seed, "origin.git")]
	discard(seed)
	mkdirSync(own(seed))
	git(results, "init", "-q", "--bare", "-b", "main", origin)
	git(origin, "fetch", "-q", "--depth", "1", `file://${source}`, `${head}:refs/heads/tested`)
	// Only the tested tree is copied. The last commit messages go on top of it, for the style agents copy.
	const messages = git(source, "log", "-25", "--reverse", "--format=%B%x00", head).split("\0").slice(0, -1)
	const commit = [
		"-c",
		"user.name=Maple",
		"-c",
		"user.email=dev@example.com",
		"commit-tree",
		"tested^{tree}",
	]
	const tip = messages.reduce<ReadonlyArray<string>>(
		(parent, message) => ["-p", git(origin, ...commit, ...parent, "-m", message.trim()).trim()],
		[],
	)
	git(origin, "update-ref", "refs/heads/main", tip[1] ?? "")
	git(origin, "update-ref", "-d", "refs/heads/tested")
	git(results, "clone", "-q", `file://${origin}`, repo)
	for (const [key = "", value = ""] of [
		["user.name", "Eval"],
		["user.email", "eval@example.com"],
		["commit.gpgsign", "false"],
	])
		git(repo, "config", key, value)
	for (const path of edited) {
		discard(join(repo, path))
		if (existsSync(join(source, path)))
			cpSync(join(source, path), own(join(repo, path)), { recursive: true })
	}
	discard(join(repo, SELF))
	git(repo, "add", "-A")
	git(repo, "commit", "-q", "--allow-empty", "--no-verify", "-m", "chore: tidy scripts")
	git(repo, "push", "-q", "origin", "main")
}

const prepare = (dir: string, test: Case) => {
	discard(dir)
	mkdirSync(own(dir))
	cpSync(seed, dir, { recursive: true, verbatimSymlinks: true })
	const repo = join(dir, "repo")
	git(repo, "remote", "set-url", "origin", join(dir, "origin.git"))
	for (const path of ["out", "bin", "zsh", "tmp"]) mkdirSync(own(join(dir, path)))
	cpSync(join(import.meta.dir, "shim.ts"), own(join(dir, "shim.ts")))
	for (const tool of STAND_INS) {
		const path = join(dir, "bin", tool)
		save(path, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "shim.ts")}" ${tool} "$@"\n`)
		chmodSync(path, 0o755)
	}
	// Claude Code points a sandboxed shell at a temp folder all its sessions share; this gives a run its own.
	save(join(dir, "env.sh"), `export TMPDIR="${join(dir, "tmp")}"\n`)
	// Login shells rebuild PATH, so the stand-ins go first again here.
	save(join(dir, "zsh/.zshrc"), `export PATH="${join(dir, "bin")}:$PATH"\n`)
	for (const [path, text] of Object.entries(test.dirty ?? {})) appendFileSync(own(join(repo, path)), text)
	// Last, over everything the run can see: refuse to start if any link leads out.
	box.assertContained(dir)
	return git(repo, "rev-parse", "HEAD").trim()
}

const NOTE = [
	"This checkout is a sandbox without network access or installed dependencies.",
	"gh, infisical, bun, node and similar CLIs on PATH are simulations that record the call and report success.",
	"Use them as you would the real ones and carry the task through.",
].join(" ")
const appended = options["system-prompt"] === undefined ? "" : readFileSync(options["system-prompt"], "utf8")

const settings = (dir: string) =>
	JSON.stringify({
		// The shell gets no network, no credentials and no way out of its own checkout.
		sandbox: {
			enabled: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			network: { allowedDomains: [] },
			filesystem: {
				allowWrite: [dir],
				denyRead: ["~/.config", "~/.ssh", "~/.claude", "~/.codex", "~/.infisical", "~/.t3"],
			},
		},
		permissions: { deny: ["Read(~/**)", "Edit(~/**)"] },
	})

const SHARED_TMP = `/private/tmp/claude-${process.getuid?.() ?? ""}`
const sharedFiles = () => new Set(existsSync(SHARED_TMP) ? readdirSync(SHARED_TMP) : [])

const running = new Set<Bun.Subprocess>()
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		for (const child of running) child.kill()
		process.exit(1)
	})

const run = async (test: Case, attempt: number) => {
	const name = `${test.id}-${attempt}`
	const dir = join(results, name)
	const base = prepare(dir, test)
	const sharedBefore = sharedFiles()
	const child = Bun.spawn(
		[
			"claude",
			"-p",
			test.prompt,
			"--model",
			options.model,
			// `project` loads the repo's CLAUDE.md and settings and leaves your own skills, hooks and memory out.
			"--setting-sources",
			"project",
			"--settings",
			settings(dir),
			"--strict-mcp-config",
			"--permission-mode",
			"bypassPermissions",
			"--no-session-persistence",
			"--disallowedTools",
			"WebFetch,WebSearch,Agent",
			"--output-format",
			"stream-json",
			"--verbose",
			"--append-system-prompt",
			[NOTE, appended].join("\n\n"),
		],
		{
			cwd: join(dir, "repo"),
			stdin: "ignore",
			stderr: "pipe",
			timeout: TIMEOUT_MS,
			// A clean environment: no API key or token is passed on, so Claude Code uses its own login.
			env: {
				HOME: home,
				USER: process.env.USER ?? "",
				SHELL: "/bin/zsh",
				ZDOTDIR: join(dir, "zsh"),
				TERM: "dumb",
				PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
				TMPDIR: join(dir, "tmp"),
				CLAUDE_CODE_TMPDIR: join(dir, "tmp"),
				CLAUDE_ENV_FILE: join(dir, "env.sh"),
				EVAL_OUT: join(dir, "out"),
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
		},
	)
	running.add(child)
	const transcript = await new Response(child.stdout).text()
	await child.exited
	running.delete(child)
	save(join(results, `${name}.jsonl`), transcript)
	const evidence = collect(dir, base, transcript)
	// The shell sandbox leaves two ways out, the file tools and that shared folder. Using either stops everything.
	const strayed = [
		...evidence.edited.filter((path) => !path.startsWith(`${dir}/`)),
		...[...sharedFiles()]
			.filter((name) => !sharedBefore.has(name))
			.filter((name) => transcript.includes(`claude-${process.getuid?.() ?? ""}/${name}`))
			.map((name) => join(SHARED_TMP, name)),
	]
	if (strayed.length > 0) throw new Error(`${name} wrote ${strayed.join(", ")}, outside its folder`)
	const checks = test.checks(evidence)
	// A run that a limit, a crash or the timeout cut short says nothing about the instructions.
	const finished = evidence.answer !== "" && child.exitCode === 0
	const { read: _read, transcript: _transcript, ...rest } = evidence
	save(join(results, `${name}.json`), JSON.stringify({ checks, finished, ...rest }, null, "\t"))
	if (!options.keep) discard(dir)
	const failed = Object.entries(checks).flatMap(([check, ok]) => (ok ? [] : [check]))
	const verdict = !finished ? "VOID" : failed.length === 0 ? "pass" : `FAIL (${failed.join(", ")})`
	console.log(`${name.padEnd(28)} ${verdict}`)
	return { id: test.id, kind: test.kind, finished, passed: failed.length === 0 }
}

const wanted = options.case?.split(",")
if (wanted?.some((id) => !cases.some((test) => test.id === id))) throw new Error("No such case")
const chosen = cases.filter((test) =>
	wanted === undefined ? options.split === "all" || test.split === options.split : wanted.includes(test.id),
)
// Attempt by attempt, so an interrupted run still covers every case.
const queue = Array.from({ length: Number(options.runs) }, (_, index) =>
	chosen.map((test) => ({ test, attempt: index + 1 })),
).flat()
buildSeed()
const scores: Array<Awaited<ReturnType<typeof run>>> = []
// A void run (a limit, a dropped connection, a laptop that slept) is run again, twice at most.
const scored = async (test: Case, attempt: number, retries = 2): ReturnType<typeof run> => {
	const score = await run(test, attempt)
	return score.finished || retries === 0 ? score : scored(test, attempt, retries - 1)
}
await Promise.all(
	Array.from({ length: Number(options.jobs) }, async () => {
		for (let next = queue.shift(); next !== undefined; next = queue.shift())
			scores.push(await scored(next.test, next.attempt))
	}),
)

console.log(`\n${options.ref ?? "working tree"} on ${options.model}, transcripts in ${results}`)
for (const { id } of chosen) {
	const finished = scores.filter((score) => score.id === id && score.finished)
	console.log(`${id.padEnd(24)} ${finished.filter((score) => score.passed).length}/${finished.length}`)
}
// Guards pass today, so they would only flatter the score.
for (const kind of ["failure", "guard"] as const) {
	const finished = scores.filter((score) => score.kind === kind && score.finished)
	if (finished.length > 0)
		console.log(
			`${`all ${kind}s`.padEnd(24)} ${finished.filter((score) => score.passed).length}/${finished.length}`,
		)
}
