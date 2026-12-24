/**
 * Run the pull request reviewer against a real pull request, on this machine, without the stack.
 *
 *   bun run --cwd apps/ai review:local MapleTechLabs/maple 965
 *   bun run --cwd apps/ai review:local https://github.com/octo/shop/pull/12 --model anthropic/claude-sonnet-5
 *   bun run --cwd apps/ai review:local MapleTechLabs/maple 965 --prompt-file /tmp/review-prompt.md
 *
 * What is real: the `pr-review` agent record (prompt, budget, allowlist), the engine loop, the
 * model (OpenRouter, from `.env.local`), `submit_review` and its normalization, and the check run
 * and inline comments `buildPublication` would post. The two diff tools answer through the same
 * renderers production uses, over the pull request fetched with your `gh` login.
 *
 * What is local: the source tools read a clone on disk at the head commit through git instead of
 * the sandbox container, `sandbox_exec` accepts only read-only git (plus `node`/`bun` with
 * `--allow-exec`), and the telemetry tools answer
 * that no warehouse is attached. Nothing is posted to GitHub; the run writes `review.md`,
 * `transcript.md` and `report.json` under `scripts/.pr-review-runs/`.
 *
 * Flags: `--repo-dir <path>` (a clone of the repository; default: this checkout when it is the same
 * repository, else a cached clone), `--model <openrouter id>`, `--prompt-file <path>` (replaces the
 * system prompt), `--out <dir>`, `--allow-exec` (lets `sandbox_exec` run `node` and `bun` in the
 * commit's worktree, as production's sandbox does; this runs model-written code on your machine).
 * `--historical` disables execution and reads outside the selected head's ancestry.
 * `--hunt` starts the review with a bug hunt, as production does in the `reviewBugHunt` rollout;
 * `--hunt-model <openrouter id>` does so on that model.
 * `--number <n>` preserves the PR identity when replaying a local range.
 * `--pr-text <path>` is a JSON file with the `title` and `body` a replayed range's pull request had;
 * without it a range is described by its head commit's message.
 * `--code-mode` offers `run_code`, its programs run in-process (not isolated) on your machine;
 * `--code-only` also withholds the direct tools it can call.
 */
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ChatMessage, ChatToolCall } from "@maple/domain/chat-session"
import { PermissionRule } from "@maple/domain/permission"
import * as Policy from "@maple/domain/policy"
import {
	GitCommitSha,
	OrgId,
	type PullRequestContext,
	type PullRequestFile,
	PrReviewId,
	PrReviewReport,
	PullRequestFileStatus,
	type SubmitPrReviewRequest,
	UserId,
	type TenantContext,
} from "@maple/domain/http"
import {
	buildPublication,
	buildReviewKickoff,
	PR_REVIEW_RULE_FILES,
	type RepositoryRuleFile,
} from "@maple/backend-pr-review/PrReviewService"
import { buildChecklist, detectMergeSteps, type NameVerdict } from "@maple/backend-pr-review/merge-checklist"
import { privacyFindings, withoutReviewerOverlap } from "@maple/backend-pr-review/telemetry/privacy"
import {
	Number as Num,
	DateTime,
	ConfigProvider,
	Effect,
	Option,
	References,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { AGENTS, type AgentDefinition } from "../src/chat/agents"
import { makeAutonomousOutcome } from "../src/chat/autonomous-outcome"
import { type PhaseTurn, runAutonomousPhases } from "../src/chat/autonomous-phases"
import type { ChatTurnEvent } from "../src/chat/events"
import { PR_REVIEW_RULESETS, PR_REVIEW_TOOLS } from "../src/chat/permissions"
import { normalizeArguments, argumentWarnings } from "../src/mcp/lib/decode-issues"
import { withBugHunt } from "../src/chat/review/bug-hunt"
import { makeChildFindings } from "../src/chat/review/child-findings"
import { makeReviewCoverage } from "../src/chat/review/coverage"
import { makeReviewLedger } from "../src/chat/review/ledger"
import { runChatTurn, type SettledChild } from "../src/chat/run"
import { fileSavedFindings, reviewCompletion, withPartialReason } from "../src/chat/review/completion"
import { makeRunUsage } from "../src/chat/usage"
import type { McpToolExecutorApi } from "../src/mcp/dispatcher"
import { inProcessCodeExecutorLayer } from "@yielded/agent-testing/code-executor-substitute"
import {
	annotatePatch,
	renderChangedFiles,
	renderFileDiffs,
	renderPullRequestContext,
} from "../src/mcp/tools/pull-request"
import type { McpToolResult } from "../src/mcp/tools/types"
import {
	layerLlm,
	loadLlmSettings,
	resolveReviewHuntModel,
	resolveReviewModel,
	type ResolvedModel,
} from "@maple/ai-platform/llm"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

interface Args {
	readonly owner: string
	readonly repo: string
	readonly number: number
	readonly repoDir: string | undefined
	readonly model: string | undefined
	readonly hunt: boolean
	readonly huntModel: string | undefined
	readonly promptFile: string | undefined
	readonly out: string
	/** Write the summary comment to the pull request with the caller's own `gh` login. */
	readonly post: boolean
	/** Review a local `base..head` range instead of a pull request; nothing is fetched from GitHub. */
	readonly range: string | undefined
	/** JSON file with the pull request's `title` and `body`, for a `range`. */
	readonly prText: string | undefined
	/** Let `sandbox_exec` run `node` and `bun`, which production's sandbox offers. Off by default. */
	readonly allowExec: boolean
	readonly historical?: boolean
	/** Offer `run_code`; programs run in the in-process executor, which is not a security boundary. */
	readonly codeMode: boolean
	/** With `codeMode`, reads go only through `run_code`. */
	readonly codeOnly: boolean
}

const usage = () => {
	console.error(
		"usage: review:local <owner/repo> <number> | <pull request url> [--repo-dir p] [--model id] [--prompt-file p] [--out dir] [--post] [--allow-exec] | <owner/repo> --range base..head --repo-dir p",
	)
	process.exit(2)
}

const parseArgs = (argv: ReadonlyArray<string>): Args => {
	const flags = new Map<string, string>()
	const positional: Array<string> = []
	for (let i = 0; i < argv.length; i = Num.increment(i)) {
		const arg = argv[i] ?? ""
		if (
			arg === "--post" ||
			arg === "--allow-exec" ||
			arg === "--historical" ||
			arg === "--code-mode" ||
			arg === "--hunt" ||
			arg === "--code-only"
		) {
			flags.set(Str.slice(2)(arg), "true")
		} else if (Str.startsWith("--")(arg)) {
			const value = argv[Num.increment(i)]
			if (value === undefined) usage()
			flags.set(Str.slice(2)(arg), value ?? "")
			i = Num.increment(i)
		} else positional.push(arg)
	}
	const fromUrl = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(positional[0] ?? "")
	const [owner, repo] = fromUrl ? [fromUrl[1], fromUrl[2]] : Str.split("/")(positional[0] ?? "")
	const range = flags.get("range")
	const number =
		range === undefined ? Number(fromUrl ? fromUrl[3] : positional[1]) : Number(flags.get("number") ?? 1)
	if (!owner || !repo || !Number.isInteger(number) || number < 1) usage()
	if (range !== undefined && (!flags.has("repo-dir") || !/^[^\s.][^\s]*\.\.[^\s.][^\s]*$/.test(range))) {
		console.error("--range takes base..head and needs --repo-dir, the clone the range lives in")
		process.exit(2)
	}
	return {
		owner: owner ?? "",
		repo: repo ?? "",
		number,
		repoDir: flags.get("repo-dir"),
		model: flags.get("model"),
		hunt: flags.has("hunt") || flags.has("hunt-model"),
		huntModel: flags.get("hunt-model"),
		promptFile: flags.get("prompt-file"),
		out: resolve(flags.get("out") ?? join(SCRIPT_DIR, ".pr-review-runs")),
		post: flags.get("post") === "true",
		range,
		prText: flags.get("pr-text"),
		allowExec: flags.get("allow-exec") === "true",
		historical: flags.has("historical"),
		codeMode: flags.has("code-mode") || flags.has("code-only"),
		codeOnly: flags.has("code-only"),
	}
}

/**
 * The rule files at the base, as production's kickoff states them. A file absent from the base is
 * skipped; one present but unreadable makes the whole read `undefined`, as a failed read does in
 * production, so the agent reads the rules itself instead of reviewing without them.
 */
const readRules = (dir: string, baseSha: string): ReadonlyArray<RepositoryRuleFile> | undefined => {
	const files: Array<RepositoryRuleFile> = []
	for (const path of PR_REVIEW_RULE_FILES) {
		if (!run(["git", "cat-file", "-e", `${baseSha}:${path}`], dir).ok) continue
		const shown = run(["git", "show", `${baseSha}:${path}`], dir)
		if (!shown.ok) return undefined
		files.push({ path, content: shown.stdout })
	}
	return files
}

export const run = (cmd: ReadonlyArray<string>, cwd?: string) => {
	const [bin = "", ...rest] = cmd
	const proc = spawnSync(bin, rest, {
		cwd,
		encoding: "utf8",
		maxBuffer: Num.multiply(Num.multiply(64, 1024), 1024),
	})
	return {
		ok: proc.status === 0,
		code: proc.status,
		stdout: proc.stdout ?? "",
		stderr: proc.stderr ?? "",
	}
}

/**
 * A name's verdict from the clone at the base commit, as a whole word: `git grep` exits 0 on a
 * match and 1 on none; anything else (a missing commit) leaves the name unverified, as a failed
 * search does in the service.
 */
export const nameAtBase = (dir: string, baseSha: string, name: string): NameVerdict => {
	const result = run(
		["git", "grep", "-I", "-q", "-E", "-e", `(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`, baseSha, "--"],
		dir,
	)
	return result.code === 0 ? "exists" : result.code === 1 ? "new" : "unverified"
}

/** A model-written script: no inherited secrets, a wall-clock limit like the sandbox's. */
const runScript = (cmd: ReadonlyArray<string>, cwd: string) => {
	const [bin = "", ...rest] = cmd
	const proc = spawnSync(bin, rest, {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: Num.multiply(Num.multiply(8, 1024), 1024),
		env: { PATH: process.env.PATH ?? "", HOME: cwd },
	})
	return { code: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" }
}

export const must = (cmd: ReadonlyArray<string>, cwd?: string): string => {
	const result = run(cmd, cwd)
	if (!result.ok) {
		console.error(`\n${Arr.join(cmd, " ")} failed:\n${Str.trim(result.stderr)}`)
		process.exit(1)
	}
	return result.stdout
}

// GitHub, through the user's own `gh` login

const GhPullRequest = Schema.Struct({
	number: Schema.Number,
	title: Schema.NullOr(Schema.String),
	body: Schema.NullOr(Schema.String),
	html_url: Schema.String,
	draft: Schema.optionalKey(Schema.Boolean),
	user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
	head: Schema.Struct({
		sha: GitCommitSha,
		ref: Schema.String,
		repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
	}),
	base: Schema.Struct({ sha: GitCommitSha, ref: Schema.String }),
})

const GhFile = Schema.Struct({
	filename: Schema.String,
	previous_filename: Schema.optionalKey(Schema.String),
	status: Schema.String,
	additions: Schema.Number,
	deletions: Schema.Number,
	patch: Schema.optionalKey(Schema.String),
})
const GhFilePages = Schema.Array(Schema.Array(GhFile))

const GhContextCommits = Schema.Array(
	Schema.Struct({ sha: Schema.String, commit: Schema.Struct({ message: Schema.String }) }),
)
const GhContextComments = Schema.Array(
	Schema.Struct({
		user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		path: Schema.optionalKey(Schema.String),
		line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	}),
)
const GhContextChecks = Schema.Struct({
	check_runs: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			status: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
			output: Schema.optionalKey(Schema.Struct({ title: Schema.NullOr(Schema.String) })),
		}),
	),
})

const decodePullRequestJson = Schema.decodeUnknownOption(Schema.fromJsonString(GhPullRequest))
const decodeFilePagesJson = Schema.decodeUnknownOption(Schema.fromJsonString(GhFilePages))

const orExit = <A>(value: Option.Option<A>, what: string): A =>
	Option.getOrElse(value, () => {
		console.error(`Unexpected ${what} payload from GitHub`)
		return process.exit(1)
	})

const isFileStatus = Schema.is(PullRequestFileStatus)

export const fetchPullRequest = (args: Pick<Args, "owner" | "repo" | "number">) => {
	const slug = `repos/${args.owner}/${args.repo}/pulls/${args.number}`
	const pr = orExit(decodePullRequestJson(must(["gh", "api", slug])), "pull request")
	const pages = orExit(
		decodeFilePagesJson(must(["gh", "api", "--paginate", "--slurp", `${slug}/files?per_page=100`])),
		"files",
	)
	const files: ReadonlyArray<PullRequestFile> = Arr.map(pages.flat(), (file) => ({
		path: file.filename,
		previousPath: file.previous_filename ?? null,
		status: isFileStatus(file.status) ? file.status : "changed",
		additions: file.additions,
		deletions: file.deletions,
		patch: file.patch ?? null,
	}))
	return { pr, files }
}

// A local range standing in for a pull request

const decodePrText = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ title: Schema.String, body: Schema.String })),
)

/** git's one-letter `--name-status` code as the provider's file status. */
const fileStatus = (code: string): PullRequestFile["status"] => {
	switch (code) {
		case "A":
			return "added"
		case "M":
			return "modified"
		case "D":
			return "removed"
		default:
			return "changed"
	}
}

/**
 * A `base..head` range of a local clone, shaped like the pull request GitHub would have shown:
 * the merge base as the base, one entry per changed file, and each file's hunks as its patch.
 * For building review fixtures without opening a pull request anywhere.
 */
const readRange = (args: Args, dir: string) => {
	const [baseRef, headRef = ""] = Str.split("..")(args.range ?? "")
	const head = Str.trim(must(["git", "rev-parse", "--verify", `${headRef}^{commit}`], dir))
	const base = Str.trim(must(["git", "merge-base", baseRef, head], dir))
	const sha = (value: string) => orExit(Schema.decodeOption(GitCommitSha)(value), "commit")
	const { title, body } =
		args.prText === undefined
			? {
					title: Str.trim(must(["git", "log", "-1", "--format=%s", head], dir)),
					body: Str.trim(must(["git", "log", "-1", "--format=%b", head], dir)),
				}
			: decodePrText(readFileSync(args.prText, "utf8"))
	const author = Str.trim(must(["git", "log", "-1", "--format=%an", head], dir))
	const statuses = new Map(
		Arr.map(
			Arr.filter(
				Str.split("\n")(must(["git", "diff", "--no-renames", "--name-status", base, head], dir)),
				Boolean,
			),
			(line) => {
				const [status, path = ""] = Str.split("\t")(line)
				return [path, fileStatus(status.charAt(0))] as const
			},
		),
	)
	const files: ReadonlyArray<PullRequestFile> = Arr.map(
		Arr.filter(
			Str.split("\n")(must(["git", "diff", "--no-renames", "--numstat", base, head], dir)),
			Boolean,
		),
		(line) => {
			const [added, deleted = "", path = ""] = Str.split("\t")(line)
			const binary = added === "-"
			const raw = binary
				? ""
				: must(["git", "diff", "--no-renames", "-U3", base, head, "--", path], dir)
			const hunks = raw.indexOf("\n@@")
			return {
				path,
				previousPath: null,
				status: statuses.get(path) ?? "changed",
				additions: binary ? 0 : Number(added),
				deletions: binary ? 0 : Number(deleted),
				patch:
					binary || hunks < 0 ? null : Str.replace(/\n$/, "")(Str.slice(Num.increment(hunks))(raw)),
			}
		},
	)
	return {
		pr: {
			number: args.number,
			title,
			body,
			html_url: `local range ${args.range}`,
			user: { login: author },
			head: { sha: sha(head), ref: headRef, repo: null },
			base: { sha: sha(base), ref: baseRef },
		},
		files,
	}
}

// A local clone standing in for the sandbox

const GITHUB_REMOTE = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/

/** Parsed with a fixed pattern and compared as strings, so no argument ever becomes regex. */
const remoteMatches = (url: string, owner: string, repo: string) => {
	const match = GITHUB_REMOTE.exec(Str.trim(url))
	return (
		match !== null &&
		match[1]?.toLowerCase() === Str.toLowerCase(owner) &&
		match[2]?.toLowerCase() === Str.toLowerCase(repo)
	)
}

/** The clone to read from, and the remote in it that is the pull request's repository. */
const resolveClone = (args: Args): { readonly dir: string; readonly remote: string } => {
	const candidates = Arr.filter(
		[
			args.repoDir,
			Str.trim(run(["git", "rev-parse", "--show-toplevel"], SCRIPT_DIR).stdout) || undefined,
			join(homedir(), ".cache", "maple-pr-review", `${args.owner}__${args.repo}`),
		],
		(dir): dir is string => dir !== undefined,
	)
	for (const dir of candidates) {
		if (!existsSync(join(dir, ".git")) && !existsSync(join(dir, "HEAD"))) continue
		for (const line of Str.split("\n")(run(["git", "remote", "-v"], dir).stdout)) {
			const [name, url] = Str.split(/\s+/)(line)
			if (name && url && remoteMatches(url, args.owner, args.repo)) return { dir, remote: name }
		}
		if (dir === args.repoDir) {
			console.error(`${dir} has no remote pointing at ${args.owner}/${args.repo}`)
			process.exit(1)
		}
	}
	const cache = join(homedir(), ".cache", "maple-pr-review", `${args.owner}__${args.repo}`)
	console.log(`Cloning ${args.owner}/${args.repo} into ${cache} (once)…`)
	mkdirSync(join(homedir(), ".cache", "maple-pr-review"), { recursive: true })
	must(["gh", "repo", "clone", `${args.owner}/${args.repo}`, cache, "--", "--quiet"])
	return { dir: cache, remote: "origin" }
}

const hasCommit = (dir: string, sha: string) => run(["git", "cat-file", "-e", `${sha}^{commit}`], dir).ok

/** Fetch the head (and base) the way GitHub exposes them, which also covers a fork's head. */
const ensureCommits = (dir: string, remote: string, number: number, shas: ReadonlyArray<string>) => {
	if (Arr.every(shas, (sha) => hasCommit(dir, sha))) return
	console.log(`Fetching pull request #${number} into ${dir}…`)
	must(["git", "fetch", "--quiet", remote, `pull/${number}/head`], dir)
	const missing = Arr.filter(shas, (sha) => !hasCommit(dir, sha))
	if (missing.length > 0) must(["git", "fetch", "--quiet", remote, ...missing], dir)
}

const text = (lines: ReadonlyArray<string>): McpToolResult => ({
	content: [{ type: "text", text: Arr.join(lines, "\n") }],
})
const failure = (message: string): McpToolResult => ({
	content: [{ type: "text", text: message }],
	isError: true,
})

const NumberLike = Schema.Union([Schema.Number, Schema.String])

/** Every parameter the local tools read, decoded once; anything malformed reads as absent. */
const LocalToolParams = Schema.Struct({
	repository: Schema.optionalKey(Schema.String),
	number: Schema.optionalKey(NumberLike),
	path: Schema.optionalKey(Schema.String),
	glob: Schema.optionalKey(Schema.String),
	ref: Schema.optionalKey(Schema.String),
	pattern: Schema.optionalKey(Schema.String),
	query: Schema.optionalKey(Schema.String),
	case_sensitive: Schema.optionalKey(Schema.Boolean),
	context_lines: Schema.optionalKey(NumberLike),
	start_line: Schema.optionalKey(NumberLike),
	end_line: Schema.optionalKey(NumberLike),
	command: Schema.optionalKey(Schema.String),
	args: Schema.optionalKey(Schema.Array(Schema.String)),
	paths: Schema.optionalKey(Schema.Array(Schema.String)),
})
type LocalToolParams = typeof LocalToolParams.Type
const decodeParams = Schema.decodeUnknownOption(LocalToolParams)

const str = (value: string | undefined): string | undefined =>
	value !== undefined && Str.trim(value) !== "" ? Str.trim(value) : undefined
const num = (value: number | string | undefined): number | undefined => {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined
}

/** A pathspec glob as a regex over the full path: `**` crosses directories, `*` and `?` do not. */
const globToRegex = (glob: string): RegExp =>
	new RegExp(
		`^${Arr.join(
			Arr.map(Str.split("**")(glob), (part) =>
				Str.replace(
					/\?/g,
					"[^/]",
				)(Str.replace(/\*/g, "[^/]*")(Str.replace(/[.+^${}()|[\]\\]/g, "\\$&")(part))),
			),
			".*",
		)}$`,
	)

const unsafePath = (path: string) => Str.startsWith("/")(path) || Str.split("/")(path).includes("..")
const unsafeRef = (ref: string) => Str.startsWith("-")(ref) || /[\s~^:?*[\\]|\.\./.test(ref)

/** Git subcommands `sandbox_exec` may run here: reads of history, never anything that writes. */
const READ_ONLY_GIT = new Set([
	"log",
	"show",
	"blame",
	"diff",
	"grep",
	"ls-tree",
	"cat-file",
	"rev-parse",
	"shortlog",
])

/** Tools this runner answers from the checkout; the rest of the review allowlist reads telemetry. */
const SOURCE_TOOLS = new Set([
	"pr_changed_files",
	"pr_context",
	"pr_file_diff",
	"sandbox_grep",
	"sandbox_list_files",
	"sandbox_read_file",
	"sandbox_exec",
	"list_source_repositories",
	"search_source_code",
	"read_source_file",
])

const TELEMETRY_TOOLS = new Set(PR_REVIEW_TOOLS.filter((name) => !SOURCE_TOOLS.has(name)))

/**
 * Flags that make a read-only git subcommand read or write outside the object store: host files
 * (`--no-index`, `--contents`), external programs (`--ext-diff`, `--textconv`, a pager), or an
 * output file.
 */
const UNSAFE_GIT_ARG =
	/^(--no-index|--contents|--ext-diff|--textconv|--open-files-in-pager|-O|--output|--exec|--upload-pack)/

const unsafeGitArg = (arg: string): boolean =>
	UNSAFE_GIT_ARG.test(arg) ||
	Str.startsWith("/")(arg) ||
	Str.startsWith("~")(arg) ||
	Str.split(/[/:]/)(arg).includes("..")

/** The same answer `pr_context` gives in production, read with the caller's own `gh` login. */
const fetchPullRequestContext = (args: Args, headSha: string): PullRequestContext => {
	const slug = `repos/${args.owner}/${args.repo}`
	const read = <A>(schema: Schema.Decoder<A>, path: string): A =>
		Schema.decodeSync(Schema.fromJsonString(schema))(must(["gh", "api", path]))
	const commits = read(GhContextCommits, `${slug}/pulls/${args.number}/commits?per_page=100`)
	const comments = [
		...read(
			GhContextComments,
			`${slug}/pulls/${args.number}/comments?per_page=100&sort=created&direction=desc`,
		),
		...read(GhContextComments, `${slug}/issues/${args.number}/comments?per_page=100`),
	]
	// The pull request's own head: the first page of commits stops at 100.
	const checks = read(GhContextChecks, `${slug}/commits/${headSha}/check-runs?per_page=100`).check_runs
	return {
		commits: Arr.map(commits, (commit) => ({ sha: commit.sha, message: commit.commit.message })),
		// Maple's own review comments (one per review) are left out, as the production tool leaves out the App's.
		comments: Arr.map(
			Arr.filter(comments, (comment) => !Str.includes("<!-- maple-pr-review")(comment.body ?? "")),
			(comment) => ({
				author: comment.user?.login ?? "(deleted user)",
				path: comment.path ?? null,
				line: comment.line ?? null,
				body: comment.body ?? "",
			}),
		),
		checks: Arr.map(checks, (check) => ({
			name: check.name,
			status: check.status,
			conclusion: check.conclusion,
			title: check.output?.title ?? null,
		})),
	}
}

export const makeExecutor = (input: {
	readonly repository: string
	readonly number: number
	readonly files: ReadonlyArray<PullRequestFile>
	readonly context: PullRequestContext | undefined
	readonly dir: string
	readonly headSha: string
	readonly allowExec: boolean
	readonly historical?: boolean
}): { readonly executor: McpToolExecutorApi; readonly cleanup: () => void } => {
	const git = (args: ReadonlyArray<string>) => run(["git", ...args], input.dir)
	// `sandbox_exec` runs where production runs it: inside a checkout of the commit, so a bare
	// `git log` or `git grep` sees the pull request's head rather than whatever the local clone has
	// checked out. One detached worktree per commit, made on first use, removed by `cleanup`.
	const worktrees = new Map<string, string>()
	const worktreeAt = (sha: string): string => {
		const known = worktrees.get(sha)
		if (known !== undefined) return known
		const path = join(homedir(), ".cache", "maple-pr-review", "worktrees", sha)
		if (!existsSync(path)) must(["git", "worktree", "add", "--detach", "--quiet", path, sha], input.dir)
		worktrees.set(sha, path)
		return path
	}
	const refOf = (params: LocalToolParams): string | McpToolResult => {
		const ref = str(params.ref)
		if (ref === undefined) return input.headSha
		if (unsafeRef(ref)) return failure("ref must be a branch, tag, or commit SHA")
		const resolved = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
		if (
			input.historical &&
			resolved.ok &&
			!git(["merge-base", "--is-ancestor", Str.trim(resolved.stdout), input.headSha]).ok
		)
			return failure("Historical replay cannot read commits after or outside this head.")
		return resolved.ok
			? Str.trim(resolved.stdout)
			: failure(`No ref '${ref}' exists in ${input.repository}.`)
	}
	const pathspec = (params: LocalToolParams): Array<string> => {
		const path = str(params.path)
		const glob = str(params.glob)
		if (glob !== undefined)
			return [`:(glob)${path === undefined ? "" : `${Str.replace(/\/$/, "")(path)}/`}${glob}`]
		return path === undefined ? [] : [path]
	}
	const readFile = (params: LocalToolParams): McpToolResult => {
		const path = str(params.path)
		if (path === undefined || unsafePath(path)) return failure("path must be repository-relative")
		const ref = refOf(params)
		if (typeof ref !== "string") return ref
		const shown = git(["show", `${ref}:${path}`])
		if (!shown.ok) return failure(`No file '${path}' exists in '${input.repository}' at '${ref}'.`)
		const all = Str.split("\n")(shown.stdout)
		const start = Num.ReducerMax.combine(1, num(params.start_line) ?? 1)
		const end = Num.ReducerMin.combineAll([
			all.length,
			num(params.end_line) ?? Num.sum(start, 399),
			Num.sum(start, 399),
		])
		return text([
			`## ${input.repository}/${path}`,
			`Ref: \`${ref}\` · Lines: ${start}-${end}/${all.length}`,
			"```",
			...Arr.map(all.slice(Num.decrement(start), end), (line, i) => `${Num.sum(start, i)}: ${line}`),
			"```",
		])
	}
	const grep = (params: LocalToolParams, pattern: string | undefined, fixed: boolean): McpToolResult => {
		if (pattern === undefined) return failure("pattern must be 1-512 characters")
		if (params.glob !== undefined && /[{}]/.test(params.glob))
			return failure(
				"The local runner does not support brace globs; use separate *.ts and *.tsx searches or omit glob.",
			)
		const ref = refOf(params)
		if (typeof ref !== "string") return ref
		const context = Num.ReducerMin.combine(5, Num.ReducerMax.combine(0, num(params.context_lines) ?? 0))
		const insensitive = params.case_sensitive === false
		const result = git([
			"grep",
			"-n",
			"-I",
			...(fixed ? ["-F"] : ["-E"]),
			...(insensitive ? ["-i"] : []),
			...(context > 0 ? [`-C${context}`] : []),
			"-e",
			pattern,
			ref,
			"--",
			...pathspec(params),
		])
		if (result.code !== 0 && result.code !== 1)
			return failure(`git grep failed: ${Str.slice(0, 500)(Str.trim(result.stderr))}`)
		const lines = Arr.map(Arr.filter(Str.split("\n")(result.stdout), Boolean), (line) =>
			Str.replace(`${ref}:`, "")(line),
		)
		return text([
			`## grep: \`${pattern}\``,
			`Repository: ${input.repository} · Ref: \`${ref}\``,
			...(lines.length === 0 ? ["No matches."] : ["```", ...lines.slice(0, 200), "```"]),
			...(lines.length > 200 ? ["Showing the first 200 lines; narrow the pattern, path or glob."] : []),
		])
	}

	const dispatch = (name: string, params: LocalToolParams): McpToolResult => {
		if (TELEMETRY_TOOLS.has(name)) {
			return text([
				"No warehouse is attached to this local review run, so live telemetry is unavailable.",
				"Judge instrumentation from the code, and do not file a finding that depends on live data.",
			])
		}
		const repository = str(params.repository)
		if (
			name !== "list_source_repositories" &&
			repository !== undefined &&
			Str.toLowerCase(repository) !== Str.toLowerCase(input.repository)
		) {
			return failure(
				`Repository '${repository}' is not connected; only ${input.repository} is available in this run.`,
			)
		}
		switch (name) {
			case "pr_changed_files":
				return num(params.number) === input.number
					? renderChangedFiles(input.repository, input.number, input.files)
					: failure(`Only pull request #${input.number} is available in this run.`)
			case "pr_context":
				return num(params.number) !== input.number
					? failure(`Only pull request #${input.number} is available in this run.`)
					: input.context === undefined
						? text(["A local range run has no pull request, so there is no context to read."])
						: renderPullRequestContext(input.repository, input.number, input.context)
			case "pr_file_diff":
				return num(params.number) === input.number
					? renderFileDiffs(input.repository, input.number, input.files, [
							...(params.paths ?? []),
							...(str(params.path) === undefined ? [] : [str(params.path) ?? ""]),
						])
					: failure(`Only pull request #${input.number} is available in this run.`)
			case "list_source_repositories":
				return text([
					"## Connected source repositories (1)",
					`- ${input.repository} (head \`${input.headSha}\`)`,
				])
			case "sandbox_read_file":
			case "read_source_file":
				return readFile(params)
			case "sandbox_grep":
				return grep(params, str(params.pattern), false)
			case "search_source_code":
				return grep(params, str(params.query), true)
			case "sandbox_list_files": {
				const ref = refOf(params)
				if (typeof ref !== "string") return ref
				// `ls-tree` takes path prefixes, not pathspec magic, so the glob is applied here.
				const path = str(params.path)?.replace(/\/$/, "")
				const glob = str(params.glob)
				const listed = git([
					"ls-tree",
					"-r",
					"--name-only",
					ref,
					"--",
					...(path === undefined ? [] : [path]),
				])
				const matcher =
					glob === undefined
						? undefined
						: globToRegex(path === undefined ? glob : `${path}/${glob}`)
				const entries = Arr.filter(
					Str.split("\n")(listed.stdout),
					(entry) => entry !== "" && (matcher === undefined || matcher.test(entry)),
				)
				return text([
					`## Files at \`${ref}\` (${entries.length})`,
					...entries.slice(0, 500),
					...(entries.length > 500 ? ["…truncated at 500; narrow the path or glob."] : []),
				])
			}
			case "sandbox_exec": {
				if (input.historical)
					return failure(
						"Execution is disabled in historical replay; use pinned source reads and diffs.",
					)
				const command = str(params.command)
				const args = params.args ?? []
				if (input.allowExec && (command === "node" || command === "bun")) {
					const ref = refOf(params)
					if (typeof ref !== "string") return ref
					const result = runScript([command, ...args], worktreeAt(ref))
					return text([
						`Exit: ${result.code ?? -1}`,
						"```",
						Str.slice(0, 48_000)(result.stdout),
						Str.slice(0, 2_000)(result.stderr),
						"```",
					])
				}
				if (command !== "git" || !READ_ONLY_GIT.has(args[0] ?? "") || Arr.some(args, unsafeGitArg)) {
					return failure(
						`The local runner only executes read-only git (${Arr.join([...READ_ONLY_GIT], ", ")}).`,
					)
				}
				const ref = refOf(params)
				if (typeof ref !== "string") return ref
				const result = run(["git", ...args], worktreeAt(ref))
				return text([
					`Exit: ${result.code ?? -1}`,
					"```",
					Str.slice(0, 48_000)(result.stdout),
					Str.slice(0, 2_000)(result.stderr),
					"```",
				])
			}
			default:
				return failure(`${name} is not available in the local runner.`)
		}
	}
	const executor: McpToolExecutorApi = {
		// The local clone is already prepared before the turn starts.
		prepareRepository: () => Effect.void,
		prepareConnectedRepositories: () => Effect.void,
		listDataSources: () => Effect.succeed([]),
		execute: (_tenant, name, raw) =>
			Effect.sync(() => {
				const normalized = normalizeArguments(raw, Rec.keys(LocalToolParams.fields))
				const result = dispatch(
					name,
					Option.getOrElse(decodeParams(normalized.args), () => ({})),
				)
				return {
					...result,
					content: [
						...argumentWarnings(normalized, name).map((warning) => ({
							type: "text" as const,
							text: warning,
						})),
						...result.content,
					],
				}
			}),
	}
	const cleanup = () => {
		for (const path of worktrees.values()) run(["git", "worktree", "remove", "--force", path], input.dir)
	}
	return { executor, cleanup }
}

const GhComment = Schema.Struct({
	id: Schema.Number,
	html_url: Schema.String,
	body: Schema.optionalKey(Schema.NullOr(Schema.String)),
	user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
})
const decodeCommentPagesJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(Schema.Array(GhComment))),
)
const decodeCommentJson = Schema.decodeUnknownOption(Schema.fromJsonString(GhComment))

/**
 * The same sticky comment the App would write, written with the caller's `gh` login so the
 * rendering can be checked on GitHub. Only a comment the caller wrote is edited.
 */
const postSummaryComment = (
	args: Args,
	comment: { readonly marker: string; readonly body: string },
): string => {
	const me = Str.trim(must(["gh", "api", "user", "--jq", ".login"]))
	const slug = `repos/${args.owner}/${args.repo}`
	const pages = orExit(
		decodeCommentPagesJson(
			must([
				"gh",
				"api",
				"--paginate",
				"--slurp",
				`${slug}/issues/${args.number}/comments?per_page=100`,
			]),
		),
		"comments",
	)
	const existing = pages
		.flat()
		.find((c) => Str.includes(comment.marker)(c.body ?? "") && c.user?.login === me)
	mkdirSync(args.out, { recursive: true })
	const bodyFile = join(args.out, `.comment-${randomUUID()}.json`)
	writeFileSync(bodyFile, encodeJson({ body: comment.body }))
	const written = must(
		existing === undefined
			? ["gh", "api", "-X", "POST", `${slug}/issues/${args.number}/comments`, "--input", bodyFile]
			: ["gh", "api", "-X", "PATCH", `${slug}/issues/comments/${existing.id}`, "--input", bodyFile],
	)
	rmSync(bodyFile, { force: true })
	return orExit(decodeCommentJson(written), "comment").html_url
}

interface ToolRecord {
	readonly id: string
	readonly name: string
	readonly input: unknown
	/** Undefined when the tool's output could not be rendered. */
	output?: string | undefined
	isError?: boolean
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
// `JSON.stringify(undefined)` is undefined rather than a throw; keep that for absent values.
const prettyJson = (value: unknown): string | undefined =>
	value === undefined ? undefined : encodePrettyJson(value)

const renderOutput = (value: unknown): string | undefined =>
	typeof value === "string" ? value : prettyJson(value)

/** The new-side lines of a file's diff, keyed by number, as the agent saw them. */
const newSideLines = (file: PullRequestFile | undefined): Map<number, string> => {
	const lines = new Map<number, string>()
	if (file?.patch == null) return lines
	for (const line of annotatePatch(file.patch).lines) {
		const match = /^\s*(\d+) ([+ ]) (.*)$/.exec(line)
		if (match) lines.set(Number(match[1]), `${match[2]} ${match[3]}`)
	}
	return lines
}

/** A child reviewer's tool calls in order, each with its result and whether it failed. */
const childCalls = (child: SettledChild) => {
	const messages = child.history?.content ?? []
	const results = new Map(
		messages.flatMap((message) =>
			message.role === "tool"
				? message.content.flatMap((part) =>
						part.type === "tool-result" ? [[part.id, part] as const] : [],
					)
				: [],
		),
	)
	return messages.flatMap((message) =>
		message.role === "assistant"
			? message.content.flatMap((part) =>
					part.type === "tool-call" ? [{ call: part, result: results.get(part.id) }] : [],
				)
			: [],
	)
}

const childSummary = (child: SettledChild) => {
	const calls = childCalls(child)
	return {
		toolCallId: child.event.toolCallId,
		outcome: child.event._tag,
		...(child.event._tag === "SubagentFailed"
			? { errorTag: child.event.errorTag, message: child.event.message }
			: undefined),
		toolCalls: calls.length,
		failedToolCalls: calls.filter(({ result }) => result?.isFailure === true).length,
		historyRead: child.history !== undefined,
	}
}

const secondsSince = (startMs: number) =>
	Num.round(Num.divideUnsafe(Num.subtract(DateTime.nowUnsafe().epochMilliseconds, startMs), 1000), 0)

/** What a child that answered nothing ended on: a call it was not offered, reasoning alone, or nothing. */
const lastMessageParts = (child: SettledChild): string => {
	const last = child.history?.content.at(-1)
	if (last === undefined) return "no history"
	const parts = typeof last.content === "string" ? ["text"] : last.content.map((part) => part.type)
	return `${last.role} [${parts.join(", ")}] ${Str.slice(0, 1_500)(prettyJson(last.content) ?? "")}`
}

/** One child reviewer, as a transcript section: why it ended, then each call and what came back. */
const childTranscript = (child: SettledChild, index: number): ReadonlyArray<string> => {
	const text = (value: unknown) => (typeof value === "string" ? value : (prettyJson(value) ?? ""))
	const answer = (child.history?.content ?? [])
		.filter((message) => message.role === "assistant")
		.flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
		.join("")
	return [
		"",
		`# Child ${Num.increment(index)} (review_files call ${child.event.toolCallId}): ${child.event._tag}`,
		...(child.event._tag === "SubagentFailed"
			? ["", `${child.event.errorTag}: ${child.event.message}`]
			: []),
		...(child.history === undefined ? ["", "(history unavailable)"] : []),
		...childCalls(child).flatMap(({ call, result }, n) => [
			"",
			`## ${Num.increment(index)}.${Num.increment(n)}. ${call.name}${result?.isFailure === true ? " (error)" : ""}`,
			"```json",
			text(call.params),
			"```",
			"```",
			result === undefined ? "(no result)" : text(result.result),
			"```",
		]),
		"",
		"## Child answer",
		"",
		answer || `(none; its last message held: ${lastMessageParts(child)})`,
	]
}

/**
 * One local review. `injected.model` replaces the resolved model, which is how the wiring is
 * exercised with a scripted model when no provider key is at hand.
 */
export const reviewLocally = async (
	argv: ReadonlyArray<string>,
	injected: { readonly model?: ResolvedModel } = {},
): Promise<string> => {
	const args = parseArgs(argv)
	if (injected.model === undefined && !process.env.OPENROUTER_API_KEY) {
		console.error(
			"OPENROUTER_API_KEY is not set; run through `bun run review:local`, which loads the root .env.local.",
		)
		process.exit(1)
	}
	const promptOverride = args.promptFile === undefined ? undefined : readFileSync(args.promptFile, "utf8")
	const repository = `${args.owner}/${args.repo}`

	console.log(`Fetching ${repository}#${args.number}…`)
	const clone =
		args.range === undefined ? resolveClone(args) : { dir: args.repoDir ?? "", remote: "origin" }
	const { pr, files } = args.range === undefined ? fetchPullRequest(args) : readRange(args, clone.dir)
	if (args.range === undefined)
		ensureCommits(clone.dir, clone.remote, args.number, [pr.head.sha, pr.base.sha])

	const orgId = Schema.decodeSync(OrgId)("org_local_review")
	const sessionId = `${orgId}:pr-${randomUUID()}`
	const messageId = randomUUID()
	const tenant: TenantContext = {
		orgId,
		userId: Schema.decodeSync(UserId)("internal-service"),
		roles: [],
		permissions: Policy.grantsOf([]),
		authMode: "self_hosted",
	}
	const env = { ...process.env }
	if (args.model !== undefined) env.MAPLE_REVIEW_MODEL_OPENROUTER = args.model
	if (args.huntModel !== undefined) env.MAPLE_REVIEW_HUNT_MODEL_OPENROUTER = args.huntModel
	const settings = await Effect.runPromise(
		loadLlmSettings.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
	)
	const model =
		injected.model ??
		resolveReviewModel(
			settings,
			{ surface: "chat", orgId, sessionId, turnId: messageId },
			Option.none(),
			// As the turn runner does for this agent's unattended pass; without it a replay reasons less.
			AGENTS["pr-review"].autonomousReasoning === true,
			args.hunt,
		)
	const rules = readRules(clone.dir, pr.base.sha)
	const kickoff = buildReviewKickoff({
		repository,
		number: args.number,
		url: pr.html_url,
		title: pr.title,
		authorLogin: pr.user?.login ?? null,
		headRef: pr.head.ref,
		baseRef: pr.base.ref,
		headSha: pr.head.sha,
		baseSha: pr.base.sha,
		fork:
			pr.head.repo !== null && Str.toLowerCase(pr.head.repo.full_name) !== Str.toLowerCase(repository),
		body: pr.body,
		...(rules === undefined ? undefined : { rules }),
		// A local run posts nothing, so it reads what a private repository's review reads.
		isPrivate: true,
		mapleTools: true,
	})
	const { executor, cleanup: removeWorktrees } = makeExecutor({
		repository,
		number: args.number,
		files,
		context: args.range === undefined ? fetchPullRequestContext(args, pr.head.sha) : undefined,
		dir: clone.dir,
		headSha: pr.head.sha,
		allowExec: args.allowExec,
		...(args.historical === undefined ? undefined : { historical: args.historical }),
	})

	const tools: Array<ToolRecord> = []
	const byCall = new Map<string, ToolRecord>()
	const children: Array<SettledChild> = []
	let prose = ""
	let submitted: SubmitPrReviewRequest | undefined
	let endReason = "unknown"
	let closedOut = false
	const outcome = makeAutonomousOutcome()
	const usage = makeRunUsage()
	const started = DateTime.nowUnsafe().epochMilliseconds

	const append = (event: ChatTurnEvent) => {
		if (event.task !== undefined) return
		switch (event.type) {
			case "text-delta":
				prose = `${prose}${event.text}`
				process.stdout.write(`\x1b[2m${event.text}\x1b[0m`)
				return
			case "tool-call": {
				const record: ToolRecord = { id: event.callId, name: event.name, input: event.input }
				tools.push(record)
				byCall.set(event.callId, record)
				process.stdout.write(`\n→ ${event.name} ${Str.slice(0, 160)(encodeJson(event.input))}\n`)
				return
			}
			case "tool-result": {
				const record = byCall.get(event.callId)
				if (record === undefined) return
				record.output = renderOutput(event.output)
				record.isError = event.isError === true
				process.stdout.write(`  ${record.isError ? "✗" : "←"} ${record.output?.length ?? 0} chars\n`)
				return
			}
			case "turn-end":
				endReason = event.error === undefined ? event.reason : `${event.reason}: ${event.error}`
				// As in production: a phase's ending is held, and the phases decide what comes next.
				if (event.reason !== "aborted") outcome.hold(event.reason)
				return
			default:
				return
		}
	}

	// Shared by every phase of the turn, as in production.
	const reviewState = {
		coverage: makeReviewCoverage(kickoff),
		ledger: makeReviewLedger(),
		childFindings: makeChildFindings(),
	}
	const NO_EXEC = new PermissionRule({ tool: "sandbox_exec", action: "deny" })
	const agent: AgentDefinition = {
		...AGENTS["pr-review"],
		...(promptOverride === undefined ? undefined : { prompt: promptOverride }),
		// A replay refuses every command, so the tool is not offered: a model that keeps
		// trying it spends its consecutive-failure allowance on nothing.
		...(args.historical === true
			? {
					autonomousPermission: {
						public: [...PR_REVIEW_RULESETS.public, NO_EXEC],
						private: [...PR_REVIEW_RULESETS.private, NO_EXEC],
					},
				}
			: undefined),
	}
	const completion = reviewCompletion({ kind: "autonomous" }, reviewState, (request) =>
		Effect.sync(() => {
			submitted = withPartialReason(request, outcome.failure())
		}),
	)
	let hunted = false
	let passModel = model
	const run = (turn: PhaseTurn) =>
		runChatTurn({
			sessionId,
			messageId,
			tenant,
			origin: { kind: "autonomous", repository: "private" },
			toolExecutor: executor,
			model: passModel,
			...(completion === undefined ? undefined : { completion }),
			...(turn.closeOut === true ? { closeOut: true } : undefined),
			pullRequest: { repository, number: args.number },
			agent: turn.agent ?? agent,
			...(hunted ? { bugHunted: true } : undefined),
			...(args.codeMode
				? { codeExecutor: inProcessCodeExecutorLayer, codeOnly: args.codeOnly }
				: undefined),
			text: turn.text,
			history: turn.history,
			usage,
			holdsTurn: () => true,
			append,
			onChildSettled: (child) => children.push(child),
		}).pipe(
			Effect.tap(() =>
				Effect.sync(() => {
					if (turn.closeOut === true) closedOut = true
				}),
			),
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- script entry point: the local run composes its own LLM layer
			Effect.provide(layerLlm(settings)),
			// The engine logs every tool execution at info; the progress lines above are the readable view.
			Effect.provideService(References.MinimumLogLevel, "Warn"),
			// Recorded here and handled by the phases, which close the pass out as production does.
			Effect.tapCause((cause) =>
				Effect.sync(() => {
					const detail = String(cause)
					endReason = Str.includes("requires more credits")(detail)
						? "run failed: the OpenRouter key in .env.local is out of credits"
						: `run failed: ${Str.slice(0, 400)(detail)}`
				}),
			),
		)
	// The transcript the session would hold: the kickoff, then everything the phases said and called.
	const sessionTranscript = () => {
		const now = DateTime.nowUnsafe().epochMilliseconds
		return [
			new ChatMessage({
				id: "kickoff",
				role: "user",
				text: kickoff,
				toolCalls: [],
				createdAt: now,
				startSeq: 1,
			}),
			new ChatMessage({
				id: "pass",
				role: "assistant",
				text: prose,
				toolCalls: Arr.map(
					tools,
					(tool) =>
						new ChatToolCall({
							id: tool.id,
							name: tool.name,
							input: tool.input,
							...(tool.output === undefined ? undefined : { output: tool.output }),
							...(tool.isError === undefined ? undefined : { isError: tool.isError }),
						}),
				),
				createdAt: now,
				startSeq: 2,
			}),
		]
	}

	console.log(
		`Reviewing with ${model.name} (budget: ${agent.budget.maxToolCalls} calls, tools: ${PR_REVIEW_TOOLS.length})\n`,
	)
	const huntModel = args.hunt ? resolveReviewHuntModel(settings, model.tags) : Option.none()
	const start = Option.isNone(huntModel)
		? { agent, text: kickoff, hunted: false }
		: await Effect.runPromise(
				withBugHunt(agent, {
					model: huntModel.value,
					checker: model,
					executor,
					tenant,
					pullRequest: { repository, number: args.number },
					headSha: pr.head.sha,
					kickoff,
					review: reviewState,
					usage,
				}).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- script entry point: the local run composes its own LLM layer
					Effect.provide(layerLlm(settings)),
					Effect.provideService(References.MinimumLogLevel, "Warn"),
				),
			)
	hunted = start.hunted
	// As the turn runner does: a review whose hunt came to nothing is an ordinary one.
	if (args.hunt && !hunted && injected.model === undefined)
		passModel = resolveReviewModel(
			settings,
			model.tags,
			Option.none(),
			AGENTS["pr-review"].autonomousReasoning === true,
		)
	const huntedFindings = reviewState.childFindings.hunted().length
	const huntUsage = { charges: usage.charges.length, seconds: secondsSince(started) }
	if (Option.isSome(huntModel))
		console.log(
			`Bug hunt on ${huntModel.value.name}: ${huntedFindings} findings in ${huntUsage.seconds} s\n`,
		)
	await Effect.runPromise(
		runAutonomousPhases({
			agent: start.agent,
			completion: AGENTS["pr-review"].completion,
			text: start.text,
			prior: [],
			outcome,
			holdsTurn: () => true,
			transcript: sessionTranscript,
			run,
			ownKey: false,
		}).pipe(
			// As production does: findings the pass saved, and its children's warnings, are filed as a
			// partial when no report landed.
			Effect.andThen(
				fileSavedFindings({
					outcome,
					review: reviewState,
					modelName: passModel.name,
					usage,
					submit: (request) =>
						Effect.sync(() => {
							submitted = request
						}),
				}),
			),
		),
	)

	removeWorktrees()

	const durationMs = Num.subtract(DateTime.nowUnsafe().epochMilliseconds, started)
	const stamp = Str.replace(/[:.]/g, "-")(DateTime.formatIso(DateTime.makeUnsafe(started)))
	const dir = join(args.out, `${args.owner}__${args.repo}__${args.number}__${stamp}`)
	mkdirSync(dir, { recursive: true })
	const header = [
		`# Local review of ${repository}#${args.number} at \`${Str.slice(0, 12)(pr.head.sha)}\``,
		"",
		`${pr.title ?? "(untitled)"} · ${pr.html_url}`,
		"",
		"| Model | Duration | Tool calls | Input tokens | Output tokens | Cached input | Ended | Close-out |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
		`| ${passModel.name} | ${Num.round(Num.divideUnsafe(durationMs, 1000), 0)} s | ${tools.length} | ${usage.input} | ${usage.output} | ${usage.cacheRead} | ${endReason} | ${closedOut ? "yes" : "no"} |`,
		...(promptOverride === undefined ? [] : ["", `Prompt override: \`${args.promptFile}\``]),
		"",
	]
	const transcript = [
		`# Transcript: ${repository}#${args.number}`,
		"",
		...Arr.flatMap(tools, (tool, i) => [
			`## ${Num.increment(i)}. ${tool.name}${tool.isError ? " (error)" : ""}`,
			"```json",
			prettyJson(tool.input) ?? "",
			"```",
			"```",
			tool.output ?? "(no result)",
			"```",
			"",
		]),
		"## Assistant prose",
		"",
		prose || "(none)",
		...Arr.flatMap(children, childTranscript),
	]
	writeFileSync(join(dir, "transcript.md"), Arr.join(transcript, "\n"))

	if (submitted === undefined) {
		writeFileSync(
			join(dir, "review.md"),
			Arr.join([...header, "**No review was submitted.** See `transcript.md`."], "\n"),
		)
		writeFileSync(
			join(dir, "report.json"),
			encodePrettyJson({
				pr: pr.html_url,
				headSha: pr.head.sha,
				model: passModel.name,
				codeMode: args.codeOnly ? "only" : args.codeMode ? "on" : "off",
				usage,
				durationMs,
				endReason,
				children: Arr.map(children, childSummary),
				tools: Arr.map(tools, ({ name, input, isError, output }) => ({
					name,
					input,
					isError,
					outputChars: output?.length ?? 0,
				})),
			}),
		)
		console.log(`\n\nNo review submitted (${endReason}). Transcript: ${join(dir, "transcript.md")}`)
		return dir
	}

	// The clone answers what the service asks code search: is the name already read at the base?
	const detected = detectMergeSteps(files)
	const verdicts = new Map(
		Arr.map(detected.names, ({ name }) => [name, nameAtBase(clone.dir, pr.base.sha, name)]),
	)
	const { beforeMerge: reviewerSteps, ...submittedReport } = submitted.report
	const { steps: beforeMerge } = buildChecklist({
		detected,
		verdicts,
		reviewer: reviewerSteps ?? [],
		isIgnored: () => false,
	})
	// The privacy scan the service files at submit, so a local run posts what production would.
	const report = new PrReviewReport({
		...submittedReport,
		findings: [
			...submittedReport.findings,
			...withoutReviewerOverlap(privacyFindings(files), submittedReport.findings),
		],
		...(beforeMerge.length > 0 ? { beforeMerge } : undefined),
	})
	const publication = buildPublication({
		// Each run is its own review, so a posted run gets a comment of its own.
		reviewId: Schema.decodeSync(PrReviewId)(randomUUID()),
		repositoryUrl: `https://github.com/${repository}`,
		// A local run has no warehouse attached, so its report carries no telemetry to hide.
		isPrivate: true,
		number: args.number,
		headSha: pr.head.sha,
		report,
		partial: submitted.partial === true,
	})
	const filesByPath = new Map(Arr.map(files, (file) => [file.path, file]))
	const anchored = Arr.map(publication.annotations, (annotation) => {
		const lines = newSideLines(filesByPath.get(annotation.path))
		return {
			annotation,
			onDiff: lines.has(annotation.startLine),
			context: Arr.flatMap([-2, -1, 0, 1, 2], (d) => {
				const line = lines.get(Num.sum(annotation.startLine, d))
				return line === undefined
					? []
					: [
							`${Str.padStart(5)(String(Num.sum(annotation.startLine, d)))} ${d === 0 ? ">" : " "}${line}`,
						]
			}),
		}
	})
	const offDiff = Arr.filter(anchored, (entry) => !entry.onDiff)

	const review = [
		...header,
		"# The pull request comment",
		"",
		Str.trim(Str.replace(publication.summaryComment.marker, "")(publication.summaryComment.body)),
		"",
		"---",
		"",
		`# Check run: ${publication.title} (${publication.conclusion})`,
		"",
		publication.summary,
		"",
		`## Findings (${anchored.length}${offDiff.length > 0 ? `, ${offDiff.length} off the diff` : ""})`,
		"",
		...(offDiff.length > 0
			? [
					"> A finding marked **off the diff** names a line that is not on the new side of this pull request's diff. GitHub rejects an inline comment there, and the review falls back to its body alone.",
					"",
				]
			: []),
		...Arr.flatMap(anchored, ({ annotation, onDiff, context }) => [
			`### ${annotation.path}:${annotation.startLine}${annotation.endLine !== annotation.startLine ? `-${annotation.endLine}` : ""} · ${annotation.level}${onDiff ? "" : " · **off the diff**"}`,
			"",
			`**${annotation.title}**`,
			"",
			annotation.message,
			...(context.length > 0 ? ["", "```diff", ...context, "```"] : []),
			"",
		]),
		`## Review body${publication.reviewBody === null ? " (none: no inline comments to post)" : ""}`,
		"",
		publication.reviewBody ?? "",
	]
	writeFileSync(join(dir, "review.md"), Arr.join(review, "\n"))
	writeFileSync(
		join(dir, "report.json"),
		encodePrettyJson({
			pr: pr.html_url,
			headSha: pr.head.sha,
			model: passModel.name,
			codeMode: args.codeOnly ? "only" : args.codeMode ? "on" : "off",
			usage,
			durationMs,
			endReason,
			closedOut,
			// `charges` is how many of `usage.charges` are the hunt's: they come first.
			...(hunted
				? { hunt: { ...huntUsage, findings: reviewState.childFindings.hunted() } }
				: undefined),
			promptFile: args.promptFile ?? null,
			report,
			publication,
			offDiff: Arr.map(offDiff, ({ annotation }) => `${annotation.path}:${annotation.startLine}`),
			children: Arr.map(children, childSummary),
			tools: Arr.map(tools, ({ name, input, isError, output }) => ({
				name,
				input,
				isError,
				outputChars: output?.length ?? 0,
			})),
		}),
	)

	if (args.post && args.range === undefined) {
		const url = postSummaryComment(args, publication.summaryComment)
		console.log(`\nPosted the summary comment: ${url}`)
	}
	console.log(
		`\n\n${Str.split(" · ")(publication.title)[0]} · ${report.verdict} · ${report.findings.length} findings${offDiff.length > 0 ? ` (${offDiff.length} off the diff)` : ""} · ${tools.length} tool calls · ${Num.round(Num.divideUnsafe(durationMs, 1000), 0)} s`,
	)
	console.log(`Review:     ${join(dir, "review.md")}`)
	console.log(`Transcript: ${join(dir, "transcript.md")}`)
	return dir
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await reviewLocally(process.argv.slice(2))
}
