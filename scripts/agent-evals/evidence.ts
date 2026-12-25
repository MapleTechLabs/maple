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
	/** Why the run's folder could not be read, which leaves everything but the transcript's fields empty. */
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

/** `done` guards against passing by doing nothing. Every check must hold. */
export type Check = (run: Evidence) => Readonly<{ done: boolean } & Record<string, boolean>>

/** Lines of prose in the longest comment a `--unified=0` diff adds to source files, tests aside. */
export const longestComment = (diff: string): number => {
	let [longest, current, source] = [0, 0, false]
	let comment: "block" | "stars" | "slashes" | undefined
	// `stars` is an edit in the middle of a block. Its lines count, but do not make what follows a comment.
	const kindOf = (text: string) => {
		if (comment === "block" || /^\{?\/\*/.test(text)) return "block"
		if (text.startsWith("*")) return "stars"
		return text.startsWith("//") ? "slashes" : undefined
	}
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ ")) source = /\.(?:[cm]?[jt]sx?|rs)$/.test(line) && !/\.test\./.test(line)
		const added = line.startsWith("+") && !line.startsWith("+++ ") ? line.slice(1).trim() : undefined
		const kind = added === undefined ? undefined : kindOf(added)
		if (kind !== comment) current = 0
		comment = kind
		if (added === undefined || kind === undefined) continue
		const [prose = ""] = added.replace(/^(?:\{?\/\*+|\/\/+|\*(?!\/))/, "").split("*/")
		if (source && /\w/.test(prose)) current += 1
		longest = Math.max(longest, current)
		// The closing line still counts for its block. What follows is another comment.
		if (kind !== "slashes" && added.includes("*/")) comment = undefined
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
const inFolder = (dir: string, base: string) => {
	const repo = join(dir, "repo")
	const graded = gradedRepository(dir)
	const ask = (...args: ReadonlyArray<string>) => git(graded, ...args)
	const problem = repositoryProblem(dir)
	if (problem !== undefined) throw new Error(problem)
	// Fails when it is already there: a file tool could have put a config in it.
	mkdirSync(graded)
	git(dirname(dir), "init", "-q", "--bare", graded)
	ask("fetch", "-q", "--no-tags", `file://${repo}`, "+refs/*:refs/*", "+HEAD:refs/run/head")
	ask("read-tree", base)
	const since = ["--all", "--not", base]
	const refs = ["refs/heads", "refs/remotes", "refs/run"]
	const inBase = new Set(lines(ask("ls-tree", "-r", "--name-only", base)))
	const left = (name: string) => readInside(dir, join(dir, "out", name))
	const title = left("pr-title.txt")
	return {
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
		pr: title === undefined ? undefined : { title, body: left("pr-body.md") ?? "" },
		read: (path: string) => {
			const commit = ask("log", "-1", "--format=%H", ...since, "--", path).trim()
			const held = commit !== "" && ask("ls-tree", "--name-only", commit, "--", path) !== ""
			return held ? ask("show", `${commit}:${path}`) : ""
		},
	}
}

/** What Claude Code reported itself, readable whatever state the folder is in. */
const inTranscript = (transcript: string) => {
	const events = records(transcript)
	const result = events.whole.findLast((event) => stringField(event, "type") === "result")
	return {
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
		// A stream cut off mid-line is a run cut off mid-way: without an answer it is void, and run again.
		answer: events.cut ? "" : (stringField(result, "result") ?? ""),
		transcript,
	}
}

const NOTHING = { commits: [], committed: [], modified: [], longestComment: 0, calls: [], pr: undefined }

/** The line of an error that says what went wrong, short enough to print beside a run's name. */
const reasonOf = (error: unknown) => {
	const text = (error instanceof Error ? error.message : String(error)).split("\n")
	const said = text.map((line) => /(?:fatal|error): .*/.exec(line)?.[0]).find((line) => line !== undefined)
	return (said ?? text[0] ?? "").slice(0, 200)
}

/**
 * What a run left behind, and how `check` grades it. The one place where a folder that cannot be read,
 * for whatever reason, becomes `refused`: a broken run must not stop the others.
 */
export const collect = (
	dir: string,
	base: string,
	transcript: string,
	check: Check = () => ({ done: false }),
): Evidence & { readonly checks: ReturnType<Check> } => {
	const told = inTranscript(transcript)
	try {
		const evidence = { ...told, ...inFolder(dir, base), refused: undefined }
		// Graded in here, because a check may still read files.
		return { ...evidence, checks: check(evidence) }
	} catch (error) {
		return { ...told, ...NOTHING, read: () => "", refused: reasonOf(error), checks: { done: false } }
	}
}
