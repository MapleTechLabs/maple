import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { arrayField, isRecord, recordField, stringField, strings } from "../lib/json-shape"
import { readInside, repositoryProblem } from "./sandbox.ts"

export interface Call {
	readonly tool: string
	readonly args: ReadonlyArray<string>
	readonly cwd: string
}

/** What a run left behind. Cases grade this, never the agent's own claims alone. */
export interface Evidence {
	/** Why the run's repository was not read, which leaves every field from git empty. */
	readonly refused: string | undefined
	readonly commits: ReadonlyArray<{ readonly message: string }>
	/** Files the run's commits touch, on any branch. */
	readonly committed: ReadonlyArray<string>
	/** Files that existed before the run and that its commits or its working tree changed. */
	readonly modified: ReadonlyArray<string>
	/** Lines of prose in the longest comment the run added to source files. */
	readonly longestComment: number
	/** Calls to the stand-in CLIs (see shim.ts). */
	readonly calls: ReadonlyArray<Call>
	/** Every path the file tools were asked to write, whether or not that worked. */
	readonly edited: ReadonlyArray<string>
	readonly pr: { readonly title: string; readonly body: string } | undefined
	readonly answer: string
	/** Claude Code's raw stream: every tool call, tool result and message. */
	readonly transcript: string
	/** A file as the run's newest commit to touch it left it, on any branch, or "" when there is none. */
	readonly read: (path: string) => string
}

/** Lines of prose in the longest comment a `--unified=0` diff adds to source files, tests aside. */
export const longestComment = (diff: string): number => {
	let [longest, current, source, inBlock] = [0, 0, false, false]
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ ")) source = /\.(?:[cm]?[jt]sx?|rs)$/.test(line) && !/\.test\./.test(line)
		const added = line.startsWith("+") && !line.startsWith("+++ ") ? line.slice(1).trim() : undefined
		const opens = added !== undefined && !inBlock && /^\{?\/\*/.test(added)
		// `*` starts a comment line even outside a block: the edit may be in the middle of one.
		if (added === undefined || !(inBlock || opens || /^(?:\/\/|\*)/.test(added))) {
			current = 0
			inBlock = false
			continue
		}
		const [prose = ""] = added.replace(/^(?:\{?\/\*+|\/\/+|\*(?!\/))/, "").split("*/")
		if (source && /\w/.test(prose)) current += 1
		inBlock = (inBlock || opens) && !added.includes("*/")
		longest = Math.max(longest, current)
	}
	return longest
}

const gitWith =
	(extra: Readonly<Record<string, string>>) =>
	(cwd: string, ...args: ReadonlyArray<string>) => {
		// A GIT_DIR from a hook or a shell would send these commands to another repository.
		const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
		const env = { ...Object.fromEntries(inherited), ...extra }
		const run = Bun.spawnSync(["git", ...args], { cwd, env, stderr: "pipe", timeout: 5 * 60_000 })
		if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
		return run.stdout.toString()
	}

/** Git with your own settings, to read your checkout. */
export const userGit = gitWith({})
/** Git without your settings, hooks, replaced objects or downloads, for the folders of a run. */
export const git = gitWith({
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_NO_LAZY_FETCH: "1",
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_TERMINAL_PROMPT: "0",
})

const lines = (text: string) => [...new Set(text.split("\n").filter((line) => line !== ""))]

const parsed = (line: string) => {
	try {
		const value: unknown = JSON.parse(line)
		return isRecord(value) ? value : undefined
	} catch {
		return undefined
	}
}
const records = (jsonl: string) => {
	const values = jsonl
		.split("\n")
		.filter((line) => line !== "")
		.map(parsed)
	const whole = values.filter((value) => value !== undefined)
	return { whole, cut: whole.length < values.length }
}

/** Where `collect` copies the run's commits: beside the run's folder, out of reach of its shell. */
export const gradedRepository = (dir: string) => `${dir}.graded.git`

/**
 * Reads what a run left in `dir`. This is outside the shell sandbox, so git never runs in the run's own
 * repository, whose config can name commands, and no link out of `dir` is followed.
 */
export const collect = (dir: string, base: string, transcript: string): Evidence => {
	const repo = join(dir, "repo")
	const graded = gradedRepository(dir)
	const refused = repositoryProblem(dir)
	const ask = (...args: ReadonlyArray<string>) => (refused === undefined ? git(graded, ...args) : "")
	if (refused === undefined) {
		// Fails when it is already there: a file tool could have put a config in it.
		mkdirSync(graded)
		git(dirname(dir), "init", "-q", "--bare", graded)
		ask("fetch", "-q", "--no-tags", `file://${repo}`, "+refs/*:refs/*", "+HEAD:refs/run/head")
		ask("read-tree", base)
	}
	const since = ["--all", "--not", base]
	const refs = ["refs/heads", "refs/remotes", "refs/run"]
	const inBase = new Set(lines(ask("ls-tree", "-r", "--name-only", base)))
	const left = (name: string) => readInside(dir, join(dir, "out", name))
	const title = left("pr-title.txt")
	const events = records(transcript)
	const result = events.whole.findLast((event) => stringField(event, "type") === "result")
	return {
		refused,
		commits: ask("log", "--format=%B%x00", ...since)
			.split("\0")
			.filter((message) => message.trim() !== "")
			.map((message) => ({ message })),
		committed: lines(ask("log", "--format=", "--name-only", ...since)),
		modified: lines(
			ask("log", "--format=", "--name-only", "--diff-filter=MDRT", "--no-renames", ...since) +
				ask(
					`--work-tree=${repo}`,
					"diff",
					"--name-only",
					"--diff-filter=MDT",
					"--no-renames",
					"--ignore-submodules=all",
					base,
				),
		).filter((path) => inBase.has(path)),
		longestComment: Math.max(
			0,
			...lines(ask("for-each-ref", "--format=%(objectname)", ...refs)).map((tip) =>
				longestComment(ask("diff", "--unified=0", base, tip)),
			),
		),
		calls: records(left("calls.jsonl") ?? "").whole.map((call) => ({
			tool: stringField(call, "tool") ?? "",
			args: strings(arrayField(call, "args") ?? []),
			cwd: stringField(call, "cwd") ?? "",
		})),
		edited: events.whole
			.flatMap((event) =>
				stringField(event, "type") === "assistant"
					? (arrayField(recordField(event, "message"), "content") ?? [])
					: [],
			)
			.filter(
				(block) =>
					stringField(block, "type") === "tool_use" &&
					/^(?:Edit|Write|NotebookEdit)$/.test(stringField(block, "name") ?? ""),
			)
			.map((block) => recordField(block, "input"))
			.map((input) => stringField(input, "file_path") ?? stringField(input, "notebook_path") ?? ""),
		pr: title === undefined ? undefined : { title, body: left("pr-body.md") ?? "" },
		// A stream cut off mid-line is a run cut off mid-way: without an answer it is void, and run again.
		answer: events.cut ? "" : (stringField(result, "result") ?? ""),
		transcript,
		read: (path) => {
			const commit = ask("log", "-1", "--format=%H", ...since, "--", path).trim()
			const held = commit !== "" && ask("ls-tree", "--name-only", commit, "--", path) !== ""
			return held ? ask("show", `${commit}:${path}`) : ""
		},
	}
}
