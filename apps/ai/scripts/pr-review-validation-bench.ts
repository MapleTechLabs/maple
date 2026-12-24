/**
 * Run the pull request reviewer on Greptile's Validation Bench and score it with the bench's own grader.
 *
 *   git clone https://github.com/greptileai/validation-bench <dir>
 *   bun run --cwd apps/ai review:bench --bench <dir> --sample 10
 *
 * The bench's Harbor harness needs Docker. This does the same three steps without it: rebuild the pull
 * request at its merge base and head with no later history (the bench's `snapshot.sh`), review that range
 * with `pr-review-local.ts`, and grade the findings with `graders/dist/review-score.js`. The grader's
 * matcher calls Claude Sonnet 5.5 with `ANTHROPIC_API_KEY`, or through OpenRouter when that is unset.
 *
 * Flags: `--sample <n>` (the first n tasks in a fixed shuffled order, so a larger sample extends a
 * smaller one; default 10), `--skip <n>` (leave out the first n of that order, to measure on pull requests
 * no change was tuned on), `--tasks <ids>`, `--model <openrouter id>`, `--hunt on` (start with
 * the bug hunt), `--hunt-model <openrouter id>`, `--concurrency <n>` (default 3),
 * `--out <dir>` (pass an earlier run's folder to resume it: finished tasks are kept).
 *
 * Not measured: the bench's judged precision, which needs its two agent judges. `matchedShare` is the
 * share of findings that match a labelled bug, a lower bound on precision.
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Array as Arr, DateTime, Number as Num, Order, Schema, String as Str } from "effect"
import { reportedCostMicrousd } from "@/chat/usage"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const CACHE = join(homedir(), ".cache", "maple-pr-review")
/** The bench's severities for ours. Its matcher ignores severity; only its breakdown reads it. */
const SEVERITY = { critical: "P0", warn: "P1", info: "P2" } as const

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: "\t" }))

const Task = Schema.Struct({
	task: Schema.String,
	repo: Schema.String,
	pr: Schema.Int,
	head_sha: Schema.String,
	merge_base_sha: Schema.String,
	title: Schema.String,
	description: Schema.NullOr(Schema.String),
	snapshot: Schema.Literals(["pr-commits", "head-only"]),
})
type Task = typeof Task.Type
const decodeTask = Schema.decodeSync(Schema.fromJsonString(Task))

const Report = Schema.Struct({
	model: Schema.String,
	durationMs: Schema.Number,
	endReason: Schema.String,
	usage: Schema.Struct({
		charges: Schema.Array(
			Schema.Struct({
				modelId: Schema.String,
				inputTokens: Schema.Number,
				outputTokens: Schema.Number,
				providerCostMicrousd: Schema.optionalKey(Schema.Number),
			}),
		),
	}),
	/** Absent when the reviewer never submitted. */
	report: Schema.optionalKey(
		Schema.Struct({
			findings: Schema.Array(
				Schema.Struct({
					path: Schema.String,
					line: Schema.Int,
					endLine: Schema.optionalKey(Schema.Int),
					severity: Schema.Literals(["critical", "warn", "info"]),
					category: Schema.String,
					title: Schema.String,
					body: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	),
})
const decodeReport = Schema.decodeSync(Schema.fromJsonString(Report))

const Reward = Schema.Struct({
	recall: Schema.optionalKey(Schema.Number),
	found: Schema.Int,
	issues: Schema.Int,
	comments: Schema.Int,
	matched_comments: Schema.Int,
	found_p0: Schema.Int,
	issues_p0: Schema.Int,
	found_p1: Schema.Int,
	issues_p1: Schema.Int,
	found_p2: Schema.Int,
	issues_p2: Schema.Int,
})
const decodeReward = Schema.decodeSync(Schema.fromJsonString(Reward))

const TaskResult = Schema.Struct({
	task: Schema.String,
	model: Schema.String,
	/** False when the reviewer ended without a review: its bugs count as missed. */
	submitted: Schema.Boolean,
	seconds: Schema.Number,
	costUsd: Schema.NullOr(Schema.Number),
	endReason: Schema.String,
	reward: Reward,
})
type TaskResult = typeof TaskResult.Type
const decodeResult = Schema.decodeSync(Schema.fromJsonString(TaskResult))

const fail = (message: string): never => {
	console.error(message)
	return process.exit(2)
}

const parseFlags = (argv: ReadonlyArray<string>) => {
	const known = new Set([
		"bench",
		"sample",
		"skip",
		"tasks",
		"model",
		"hunt",
		"hunt-model",
		"concurrency",
		"out",
	])
	const flags = new Map<string, string>()
	for (let i = 0; i < argv.length; i = Num.sum(i, 2)) {
		const name = Str.replace(/^--/, "")(argv[i] ?? "")
		const value = argv[Num.increment(i)]
		if (!known.has(name) || value === undefined)
			return fail(
				"usage: review:bench --bench <validation-bench clone> [--sample n [--skip n] | --tasks ids] [--model id] [--hunt on] [--hunt-model id] [--concurrency n] [--out dir]",
			)
		flags.set(name, value)
	}
	const count = (name: string, fallback: number) => {
		const n = Number(flags.get(name) ?? fallback)
		return Number.isInteger(n) && n > 0 ? n : fail(`--${name} must be a positive integer`)
	}
	return {
		bench: resolve(flags.get("bench") ?? fail("--bench needs a validation-bench clone")),
		sample: count("sample", 10),
		skip: flags.has("skip") ? count("skip", 1) : 0,
		tasks: flags.get("tasks")?.split(","),
		model: flags.get("model"),
		hunt: flags.get("hunt") === "on",
		huntModel: flags.get("hunt-model"),
		concurrency: count("concurrency", 3),
		out: resolve(
			flags.get("out") ??
				join(
					SCRIPT_DIR,
					".pr-review-evals",
					`validation-bench-${Str.replace(/[:.]/g, "-")(DateTime.formatIso(DateTime.nowUnsafe()))}`,
				),
		),
	}
}

const git = (dir: string, args: ReadonlyArray<string>, input?: string) =>
	spawnSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: Num.multiply(Num.multiply(64, 1024), 1024),
		...(input === undefined ? undefined : { input }),
	})

const gitOrThrow = (dir: string, args: ReadonlyArray<string>, input?: string): string => {
	const result = git(dir, args, input)
	if (result.status !== 0) throw new Error(`git ${Arr.join(args, " ")}: ${Str.trim(result.stderr)}`)
	return Str.trim(result.stdout)
}

/**
 * The pull request as the bench's `snapshot.sh` builds it: the merge base shallow, the head on top, no
 * remote and nothing later. The reviewer reads git objects, so nothing is checked out here.
 */
const prepareSnapshot = (task: Task): string => {
	const dir = join(CACHE, "validation-bench", task.task)
	const ready = join(dir, ".git", "maple-ready")
	if (existsSync(ready)) {
		if (gitOrThrow(dir, ["rev-parse", "HEAD"]) !== task.head_sha)
			throw new Error(`${dir} holds other commits than the bench now pins; delete it`)
		return dir
	}
	mkdirSync(dir, { recursive: true })
	gitOrThrow(dir, ["init", "-q", "--template="])
	for (const [key, value] of [
		["gc.auto", "0"],
		["maintenance.auto", "false"],
		["core.autocrlf", "false"],
		["core.longpaths", "true"],
		["core.quotepath", "false"],
		// The snapshot has no remote to download LFS objects from; their pointers are enough to review.
		["filter.lfs.process", ""],
		["filter.lfs.smudge", "cat"],
		["filter.lfs.required", "false"],
	] as const)
		gitOrThrow(dir, ["config", key, value])
	const url = `https://github.com/${task.repo}.git`
	const fetch = (args: ReadonlyArray<string>) => {
		const attempt = () => git(dir, ["fetch", "-q", "--no-tags", ...args])
		const first = attempt()
		return first.status === 0 ? first : attempt()
	}
	const base = fetch(["--depth=1", url, task.merge_base_sha])
	if (base.status !== 0) throw new Error(`merge base: ${Str.trim(base.stderr)}`)
	const depth = task.snapshot === "head-only" ? ["--depth=1"] : []
	// A fork's head is only reachable from the pull request's ref.
	if (fetch([...depth, url, task.head_sha]).status !== 0)
		fetch([...depth, url, `refs/pull/${task.pr}/head`])
	gitOrThrow(dir, ["cat-file", "-e", `${task.head_sha}^{commit}`])
	// The pull request's ref may have moved past the pinned head: its later commits hold the fixes.
	if (gitOrThrow(dir, ["rev-parse", "FETCH_HEAD"]) !== task.head_sha)
		throw new Error("the pull request's ref has moved past the bench's head")
	if (task.snapshot === "head-only") {
		const parents = Arr.filter(
			Str.split("\n")(Str.split("\n\n")(gitOrThrow(dir, ["cat-file", "commit", task.head_sha]))[0]),
			Str.startsWith("parent "),
		)
		if (parents.length !== 1 || parents[0] !== `parent ${task.merge_base_sha}`)
			gitOrThrow(dir, ["replace", "--graft", task.head_sha, task.merge_base_sha])
		// The head comes off the shallow list, or git would ignore its graft.
		const shallow = join(dir, ".git", "shallow")
		const kept = Arr.filter(
			Str.split("\n")(readFileSync(shallow, "utf8")),
			(line) => line !== task.head_sha,
		)
		writeFileSync(shallow, Arr.join(kept, "\n"))
	}
	gitOrThrow(dir, ["update-ref", "--no-deref", "HEAD", task.head_sha])
	gitOrThrow(dir, ["tag", "-f", "greptile-base", task.merge_base_sha])
	if (gitOrThrow(dir, ["merge-base", "greptile-base", "HEAD"]) !== task.merge_base_sha)
		throw new Error("the snapshot's merge base is not the bench's")
	writeFileSync(ready, "")
	return dir
}

const runProcess = (
	args: ReadonlyArray<string>,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly code: number | null; readonly output: string }> =>
	new Promise((settle, reject) => {
		const child = spawn(process.execPath, args, { cwd: dirname(SCRIPT_DIR), env })
		let output = ""
		const collect = (chunk: Buffer) => {
			output = `${output}${chunk.toString("utf8")}`
		}
		child.stdout.on("data", collect)
		child.stderr.on("data", collect)
		child.on("error", reject)
		child.on("close", (code) => settle({ code, output }))
	})

const graderEnv = (): NodeJS.ProcessEnv =>
	process.env.ANTHROPIC_API_KEY
		? process.env
		: {
				...process.env,
				ANTHROPIC_API_KEY: process.env.OPENROUTER_API_KEY,
				ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
			}

const runTask = async (task: Task, options: ReturnType<typeof parseFlags>): Promise<TaskResult> => {
	const dir = join(options.out, task.task)
	const resultFile = join(dir, "result.json")
	if (existsSync(resultFile)) return decodeResult(readFileSync(resultFile, "utf8"))
	mkdirSync(dir, { recursive: true })
	const repoDir = prepareSnapshot(task)
	const prText = join(dir, "pr-text.json")
	writeFileSync(prText, encodeJson({ title: task.title, body: task.description ?? "" }))
	// `sandbox_exec` runs read-only git in a worktree the runner makes on first use. Made here, a
	// checkout this machine cannot hold costs the tool and not the review.
	const worktree = join(CACHE, "worktrees", task.head_sha)
	const checkedOut =
		existsSync(worktree) ||
		git(repoDir, ["worktree", "add", "--detach", "--quiet", worktree, task.head_sha]).status === 0
	if (!checkedOut) console.log(`${task.task}: no checkout, so the review runs without sandbox_exec`)

	// A process of its own: the runner exits on a failed git command, and prints as it goes.
	const review = await runProcess([
		join(SCRIPT_DIR, "pr-review-local.ts"),
		task.repo,
		"--number",
		String(task.pr),
		"--range",
		`${task.merge_base_sha}..${task.head_sha}`,
		"--repo-dir",
		repoDir,
		"--pr-text",
		prText,
		"--out",
		join(dir, "review"),
		...(checkedOut ? [] : ["--historical"]),
		...(options.model === undefined ? [] : ["--model", options.model]),
		...(options.hunt ? ["--hunt"] : []),
		...(options.huntModel === undefined ? [] : ["--hunt-model", options.huntModel]),
	])
	writeFileSync(join(dir, "review.log"), review.output)
	git(repoDir, ["worktree", "remove", "--force", worktree])
	// The runner prints the run's folder last, as the transcript's path.
	const transcript = /Transcript:\s+(.+transcript\.md)\s*$/.exec(Str.trim(review.output))?.[1]
	if (review.code !== 0 || transcript === undefined)
		throw new Error(`review exited ${review.code}: ${Str.slice(-400)(Str.trim(review.output))}`)
	const report = decodeReport(readFileSync(join(dirname(transcript), "report.json"), "utf8"))

	const reviewFile = join(dir, "review.json")
	writeFileSync(
		reviewFile,
		encodeJson({
			comments: Arr.map(report.report?.findings ?? [], (finding) => ({
				file_path: finding.path,
				start_line: finding.line,
				end_line: finding.endLine ?? finding.line,
				severity: SEVERITY[finding.severity],
				category: finding.category,
				body: `${finding.title}\n\n${finding.body ?? ""}`,
			})),
		}),
	)
	const graded = await runProcess(
		[
			join(options.bench, "graders", "dist", "review-score.js"),
			reviewFile,
			join(options.bench, "tasks", task.task, "tests", "ground_truth.json"),
			dir,
			"--precision",
		],
		graderEnv(),
	)
	if (graded.code !== 0) throw new Error(`grader exited ${graded.code}: ${Str.slice(-400)(graded.output)}`)
	const cost = reportedCostMicrousd({
		charges: Arr.map(report.usage.charges, (charge) => ({
			...charge,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
		})),
	})
	const result: TaskResult = {
		task: task.task,
		model: report.model,
		submitted: report.report !== undefined,
		seconds: Num.round(Num.divideUnsafe(report.durationMs, 1000), 0),
		costUsd: cost === undefined ? null : Num.divideUnsafe(cost, 1_000_000),
		endReason: report.endReason,
		reward: decodeReward(readFileSync(join(dir, "reward.json"), "utf8")),
	}
	writeFileSync(resultFile, encodeJson(result))
	return result
}

const ratio = (part: number, whole: number) => (whole === 0 ? null : Num.divideUnsafe(part, whole))

const median = (sorted: ReadonlyArray<number>) => {
	const upper = sorted[Math.floor(Num.divideUnsafe(sorted.length, 2))]
	const lower = sorted[Math.floor(Num.divideUnsafe(Num.decrement(sorted.length), 2))]
	return upper === undefined || lower === undefined ? null : Num.divideUnsafe(Num.sum(lower, upper), 2)
}

const summarize = (results: ReadonlyArray<TaskResult>, errors: number) => {
	const total = (pick: (reward: typeof Reward.Type) => number) =>
		Num.sumAll(Arr.map(results, ({ reward }) => pick(reward)))
	const costs = Arr.flatMap(results, ({ costUsd }) => (costUsd === null ? [] : [costUsd]))
	const seconds = Arr.sort(
		Arr.map(results, (result) => result.seconds),
		Order.Number,
	)
	const severe = total((r) => Num.sum(r.issues_p0, r.issues_p1))
	return {
		reviews: results.length,
		submitted: Arr.filter(results, (result) => result.submitted).length,
		// Not in any number below: the review process or the grader crashed.
		errors,
		// The bench's headline "recall": P0 and P1 bugs, pooled.
		recallP0P1: ratio(
			total((r) => Num.sum(r.found_p0, r.found_p1)),
			severe,
		),
		foundP0P1: total((r) => Num.sum(r.found_p0, r.found_p1)),
		bugsP0P1: severe,
		recallAll: ratio(
			total((r) => r.found),
			total((r) => r.issues),
		),
		found: total((r) => r.found),
		bugs: total((r) => r.issues),
		findings: total((r) => r.comments),
		matchedShare: ratio(
			total((r) => r.matched_comments),
			total((r) => r.comments),
		),
		meanCostUsd: ratio(Num.sumAll(costs), costs.length),
		medianSeconds: median(seconds),
	}
}

const main = async () => {
	const options = parseFlags(process.argv.slice(2))
	if (!process.env.OPENROUTER_API_KEY) return fail("OPENROUTER_API_KEY is not set")
	const all = Arr.map(
		Arr.filter(
			Str.split("\n")(readFileSync(join(options.bench, "data", "validation-bench-v0.1.jsonl"), "utf8")),
			Str.isNonEmpty,
		),
		(line) => decodeTask(line),
	)
	const shuffled = Arr.sortWith(
		all,
		({ task }) => createHash("sha256").update(task).digest("hex"),
		Order.String,
	)
	const wanted = options.tasks
	const tasks =
		wanted === undefined
			? shuffled.slice(options.skip, Num.sum(options.skip, options.sample))
			: Arr.filter(all, ({ task }) => wanted.includes(task))
	if (tasks.length === 0 || (wanted !== undefined && tasks.length !== wanted.length))
		return fail("No such task in the bench.")
	mkdirSync(options.out, { recursive: true })
	// Finished tasks are kept on a resume, so a resume on other models would mix two runs' results.
	const setup = encodeJson({
		model: options.model ?? null,
		hunt: options.hunt,
		huntModel: options.huntModel ?? null,
	})
	const setupFile = join(options.out, "setup.json")
	if (existsSync(setupFile) && readFileSync(setupFile, "utf8") !== setup)
		return fail(`${options.out} holds a run with other models; pass another --out`)
	writeFileSync(setupFile, setup)
	console.log(`${tasks.length} pull requests, ${options.concurrency} at a time → ${options.out}`)

	const results: Array<TaskResult> = []
	const errors: Array<string> = []
	let next = 0
	const worker = async (): Promise<void> => {
		const task = tasks[next]
		next = Num.increment(next)
		if (task === undefined) return
		await runTask(task, options).then(
			(result) => {
				results.push(result)
				const { reward } = result
				console.log(
					`${task.task}: ${reward.found}/${reward.issues} bugs, ${reward.comments} findings, ${result.seconds} s, $${result.costUsd?.toFixed(3) ?? "?"}${result.submitted ? "" : `, NO REVIEW (${result.endReason})`}`,
				)
			},
			(error: unknown) => {
				errors.push(task.task)
				console.error(`${task.task}: ERROR ${String(error)}`)
			},
		)
		return worker()
	}
	await Promise.all(Array.from({ length: options.concurrency }, worker))
	const summary = summarize(results, errors.length)
	writeFileSync(join(options.out, "summary.json"), encodeJson({ ...summary, failedTasks: errors, results }))
	console.log(encodeJson(summary))
	if (errors.length > 0) process.exitCode = 1
}

await main()
