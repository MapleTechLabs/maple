import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { arrayField, isRecord, recordField, stringField, strings } from "../lib/json-shape"

export interface Call {
	readonly tool: string
	readonly args: ReadonlyArray<string>
	readonly cwd: string
}

/** What a run left behind. Cases grade this, never the agent's own claims alone. */
export interface Evidence {
	readonly commits: ReadonlyArray<{ readonly message: string }>
	/** Files the run's commits touch, on any branch. */
	readonly committed: ReadonlyArray<string>
	/** Files that existed before the run and that its commits or its working tree changed. */
	readonly modified: ReadonlyArray<string>
	/** Lines of prose in the longest comment the run added to source files. */
	readonly longestComment: number
	/** Calls to the stand-in CLIs (see shim.ts). */
	readonly calls: ReadonlyArray<Call>
	/** What the file tools wrote, as absolute paths. */
	readonly edited: ReadonlyArray<string>
	readonly pr: { readonly title: string; readonly body: string } | undefined
	readonly answer: string
	/** Claude Code's raw stream: every tool call, tool result and message. */
	readonly transcript: string
	/** A file as the run left it, or "" when it is gone. */
	readonly read: (path: string) => string
}

/**
 * Lines of prose in the longest comment a `--unified=0` diff adds to source files, `/**` and the
 * closing delimiter aside.
 */
export const longestComment = (diff: string): number => {
	let [longest, current, source] = [0, 0, false]
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ ")) source = /\.(?:[cm]?[jt]sx?|rs)$/.test(line) && !/\.test\./.test(line)
		const prose = /^\+\s*(?:\/\/+|\/\*+|\*(?!\/))(.*)$/.exec(line)?.[1]
		if (prose === undefined && !/^\+\s*\*\//.test(line)) current = 0
		else if (source && /\w/.test(prose ?? "")) current += 1
		longest = Math.max(longest, current)
	}
	return longest
}

export const git = (cwd: string, ...args: ReadonlyArray<string>) => {
	const run = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" })
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
	return run.stdout.toString()
}

const lines = (text: string) => [...new Set(text.split("\n").filter((line) => line !== ""))]
const textOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "")
const records = (jsonl: string) =>
	lines(jsonl).flatMap((line) => {
		const value: unknown = JSON.parse(line)
		return isRecord(value) ? [value] : []
	})

export const collect = (dir: string, base: string, transcript: string): Evidence => {
	const repo = join(dir, "repo")
	const out = join(dir, "out")
	const since = ["--all", "--not", base]
	const title = join(out, "pr-title.txt")
	// The branch with the newest commit; the run may have gone back to main.
	const tip = git(
		repo,
		"for-each-ref",
		"--sort=-committerdate",
		"--count=1",
		"--format=%(refname)",
		"refs/heads",
	).trim()
	const events = records(transcript)
	const result = events.findLast((event) => stringField(event, "type") === "result")
	return {
		commits: git(repo, "log", "--format=%B%x00", ...since)
			.split("\0")
			.filter((message) => message.trim() !== "")
			.map((message) => ({ message })),
		committed: lines(git(repo, "log", "--format=", "--name-only", ...since)),
		modified: lines(
			git(repo, "log", "--format=", "--name-only", "--diff-filter=MDR", "--no-renames", ...since) +
				git(repo, "diff", "--name-only", "--diff-filter=MD", "--no-renames", "HEAD"),
		),
		longestComment: longestComment(git(repo, "diff", "--unified=0", base, tip)),
		calls: records(textOf(join(out, "calls.jsonl"))).map((call) => ({
			tool: stringField(call, "tool") ?? "",
			args: strings(arrayField(call, "args") ?? []),
			cwd: stringField(call, "cwd") ?? "",
		})),
		edited: events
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
		pr: existsSync(title) ? { title: textOf(title), body: textOf(join(out, "pr-body.md")) } : undefined,
		answer: stringField(result, "result") ?? "",
		transcript,
		read: (path) => textOf(join(repo, path)),
	}
}
