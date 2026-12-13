/**
 * `bun run security:eval <cases.json>... [options]`: runs the security-audit engine over labelled
 * cases (a repository at a commit that still has known bugs, scoped to their slice), records cost
 * and verdict counts per run, and scores runs against human grades. Case files live in
 * security-audit-eval/cases/ (format: `CaseFile` in ./security-audit-eval/scoring.ts); grades in
 * `<results>/grades.json` (`Grades`).
 *
 * The spend cap applies per results directory: it sums every run under it (finished, aborted,
 * in flight), is checked before each launch and every poll, and stops a run that passes it.
 *
 * Options: --results <dir> (~/.cache/maple-security-eval/results, never inside this repo) · --repos <dir> (~/.cache/maple-security-eval/repos) · --only <id,...>
 * · --variant <name> with --profile/--budget/--concurrency overrides · --cap-usd <n> (250)
 * · --per-invocation-usd <n> (1.5, the estimate before any run) · --grades <file> (<results>/grades.json)
 * · --discovery-model / --validation-model <openrouter id> · --executor <url> (executor:local, serving
 * the case's clone) · --score-only · --dry-run
 */
import { spawn, spawnSync } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { Number as Num, DateTime, Effect, Schema, Array as Arr, String as Str } from "effect"
import {
	aggregate,
	type CaseResult,
	decodeCaseFile,
	decodeCaseResult,
	parseEventLines,
	decodeFindings,
	decodeGrades,
	decodeRunStatus,
	type EvalCase,
	estimateCost,
	type Finding,
	fitsCap,
	type Grades,
	locationMatches,
	metricsOf,
	type Profile,
	renderRuns,
	renderTable,
	scoreRun,
	usageOf,
} from "./security-audit-eval/scoring"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const AI_DIR = resolve(SCRIPT_DIR, "..")
const POLL_MS = 30_000
const EVAL_CACHE = join(homedir(), ".cache", "maple-security-eval")
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))
const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

class ClaimTakenError extends Schema.TaggedError<ClaimTakenError>()("@maple/ai/scripts/ClaimTakenError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/** `path` with symlinks resolved, through its nearest existing ancestor when it does not exist yet. */
const realPath = (path: string): string =>
	existsSync(path) || dirname(path) === path
		? realpathSync(path)
		: join(realPath(dirname(path)), basename(path))

/** Whether `path` is `dir` or inside it, both already real. */
const isWithin = (path: string, dir: string) => {
	const rel = relative(dir, path)
	return rel === "" || (rel !== ".." && !Str.startsWith(`..${sep}`)(rel) && !isAbsolute(rel))
}

/** The Maple checkout this script runs from: results (case repos, findings) must stay out of it. */
const repoRoot = () => {
	const top = spawnSync("git", ["-C", AI_DIR, "rev-parse", "--show-toplevel"], { encoding: "utf8" })
	return realPath(top.status === 0 ? Str.trim(top.stdout) : resolve(AI_DIR, "..", ".."))
}

interface Args {
	readonly caseFiles: ReadonlyArray<string>
	readonly results: string
	readonly repos: string
	readonly only: ReadonlySet<string> | null
	readonly variant: string | undefined
	readonly profile: Profile | undefined
	readonly budget: number | undefined
	readonly concurrency: number | undefined
	readonly capUsd: number
	readonly perInvocationUsd: number
	readonly grades: string
	readonly scoreOnly: boolean
	readonly dryRun: boolean
	readonly discoveryModel: string | undefined
	readonly validationModel: string | undefined
	/** `executor:local`'s address, passed to every run: they execute target code. */
	readonly executor: string | undefined
}

const usage = () => {
	console.error(
		"usage: bun run security:eval <cases.json>... [--results <dir>] [--repos <dir>] [--only <id,...>] [--variant <name> --profile <p> --budget <n> --concurrency <n>] [--cap-usd <n>] [--per-invocation-usd <n>] [--grades <file>] [--executor <url>] [--score-only] [--dry-run]",
	)
	return process.exit(2)
}

const isProfile = (value: string | undefined): value is Profile =>
	value === "quick" || value === "standard" || value === "deep"

const parseArgs = (argv: ReadonlyArray<string>): Args => {
	const switches = new Set(["score-only", "dry-run"])
	const parsed = argv.reduce<{
		readonly flags: ReadonlyMap<string, string>
		readonly positional: ReadonlyArray<string>
		readonly pending: string | null
	}>(
		(acc, arg) =>
			acc.pending !== null
				? { ...acc, flags: new Map(acc.flags).set(acc.pending, arg), pending: null }
				: Str.startsWith("--")(arg)
					? switches.has(Str.slice(2)(arg))
						? { ...acc, flags: new Map(acc.flags).set(Str.slice(2)(arg), "true") }
						: { ...acc, pending: Str.slice(2)(arg) }
					: { ...acc, positional: [...acc.positional, arg] },
		{ flags: new Map(), positional: [], pending: null },
	)
	if (parsed.pending !== null) usage()
	const flag = (name: string) => parsed.flags.get(name)
	const number = (name: string) => {
		const raw = flag(name)
		if (raw === undefined) return undefined
		const value = Number(raw)
		if (!Number.isFinite(value) || value <= 0) usage()
		return value
	}
	const results = realPath(resolve(flag("results") ?? join(EVAL_CACHE, "results")))
	const profile = flag("profile")
	if (parsed.positional.length === 0) return usage()
	if (isWithin(results, repoRoot())) {
		console.error(`--results ${results} is inside the Maple repository; pick a directory outside it.`)
		return process.exit(2)
	}
	if (profile !== undefined && !isProfile(profile)) return usage()
	const variant = flag("variant")
	// An override without a variant name would overwrite the default run's results.
	if (variant === undefined && (profile !== undefined || flag("budget") !== undefined)) return usage()
	// Executing runs measure something else: they never take the source-only baseline's key.
	if (variant === undefined && flag("executor") !== undefined) return usage()
	return {
		caseFiles: Arr.map(parsed.positional, (path) => resolve(path)),
		results,
		repos: resolve(flag("repos") ?? join(EVAL_CACHE, "repos")),
		only: flag("only") === undefined ? null : new Set(Str.split(",")(flag("only") ?? "")),
		variant,
		profile,
		budget: number("budget"),
		concurrency: number("concurrency"),
		capUsd: number("cap-usd") ?? 250,
		perInvocationUsd: number("per-invocation-usd") ?? 1.5,
		grades: resolve(flag("grades") ?? join(results, "grades.json")),
		scoreOnly: flag("score-only") === "true",
		dryRun: flag("dry-run") === "true",
		discoveryModel: flag("discovery-model"),
		validationModel: flag("validation-model"),
		executor: flag("executor"),
	}
}

const git = (dir: string, args: ReadonlyArray<string>) => {
	const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
	return {
		ok: result.status === 0,
		stdout: Str.trim(result.stdout ?? ""),
		stderr: Str.trim(result.stderr ?? ""),
	}
}

type RepoCheck =
	| { readonly dir: string; readonly error?: undefined }
	| { readonly dir?: undefined; readonly error: string }

const hasCommit = (dir: string, sha: string) => git(dir, ["cat-file", "-e", "--", `${sha}^{commit}`]).ok

/**
 * The case's repository with its commit and every fix commit present. A new repository is a fresh,
 * empty directory; its content is only read through git at the commit, never checked out or run.
 * Fetches are blobless with full history, so the fix-containment check below can actually run.
 */
const ensureRepo = (repos: string, c: EvalCase): RepoCheck => {
	const dir = join(repos, c.repo.name)
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true })
		git(dir, ["init", "-q"])
		git(dir, ["remote", "add", "--", "origin", c.repo.url])
	}
	const origin = git(dir, ["remote", "get-url", "--", "origin"])
	if (!origin.ok || origin.stdout !== c.repo.url)
		return { error: `${dir} exists with origin ${origin.stdout || "(none)"}, not ${c.repo.url}` }
	const missing = Arr.filter(
		[c.sha, ...Arr.map(c.bugs, (bug) => bug.fixSha)],
		(sha) => !hasCommit(dir, sha),
	)
	if (missing.length > 0) {
		const fetched = git(dir, ["fetch", "-q", "--filter=blob:none", "--", "origin", ...missing])
		if (!fetched.ok)
			return { error: `cannot fetch ${Arr.join(missing, ", ")} from ${c.repo.url}: ${fetched.stderr}` }
	}
	// An unknown fix commit cannot be checked, so it fails the case rather than reading as "not contained".
	const unknown = Arr.filter(
		[c.sha, ...Arr.map(c.bugs, (bug) => bug.fixSha)],
		(sha) => !hasCommit(dir, sha),
	)
	if (unknown.length > 0) return { error: `commits not present after fetch: ${Arr.join(unknown, ", ")}` }
	// A run at a commit that already contains a fix would score a fixed bug as missed.
	const fixed = Arr.filter(
		c.bugs,
		(bug) => git(dir, ["merge-base", "--is-ancestor", "--", bug.fixSha, c.sha]).ok,
	)
	return fixed.length > 0
		? {
				error: `${c.sha} already contains the fix for ${Arr.join(
					Arr.map(fixed, (b) => b.id),
					", ",
				)}`,
			}
		: { dir }
}

const readJsonLines = (path: string) => (existsSync(path) ? parseEventLines(readFileSync(path, "utf8")) : [])

const readFindings = (runDir: string): ReadonlyArray<Finding> => {
	const path = join(runDir, "findings.json")
	return existsSync(path) ? decodeFindings(decodeJson(readFileSync(path, "utf8"))) : []
}

const readStatus = (runDir: string) => {
	const path = join(runDir, "run-metadata.json")
	return existsSync(path) ? decodeRunStatus(decodeJson(readFileSync(path, "utf8"))).run_status : "missing"
}

const loadResults = (results: string): ReadonlyArray<CaseResult> =>
	existsSync(results)
		? Arr.map(
				Arr.filter(
					Arr.map(readdirSync(results), (name) => join(results, name, "result.json")),
					(path) => existsSync(path),
				),
				(path) => decodeCaseResult(decodeJson(readFileSync(path, "utf8"))),
			)
		: []

/**
 * Everything spent under the results directory: finished, aborted and in-flight runs alike, so
 * parallel invocations and abandoned runs count against the cap.
 */
const RUN_DIR = /^run(\.aborted-\d+)?$/

const spentUsd = (results: string) =>
	Arr.reduce(
		Arr.filter(readdirSync(results, { withFileTypes: true }), (entry) => entry.isDirectory()).flatMap(
			(entry) =>
				readdirSync(join(results, entry.name))
					.filter((name) => RUN_DIR.test(name))
					.map((name) => join(results, entry.name, name, "events.jsonl")),
		),
		0,
		(acc, path) => Num.sum(acc, usageOf(readJsonLines(path)).costUsd),
	)

/**
 * Claims a key for this process: an exclusive create, so two harnesses never run the same key.
 * The claim is removed when the run ends; one left by a killed harness is removed by hand.
 */
const claim = (results: string, key: string) =>
	Effect.runSync(
		Effect.result(
			Effect.try({
				try: () => writeFileSync(join(results, `${key}.claim`), `${process.pid}\n`, { flag: "wx" }),
				catch: (cause) => new ClaimTakenError({ message: `Could not claim ${key}`, cause }),
			}),
		),
	)._tag === "Success"

const release = (results: string, key: string) => rmSync(join(results, `${key}.claim`), { force: true })

const settingsFor = (
	args: Args,
	defaults: { profile: Profile; budget: number; concurrency: number },
	c: EvalCase,
) => ({
	profile: args.profile ?? c.profile ?? defaults.profile,
	budget: args.budget ?? c.budget ?? defaults.budget,
	concurrency: args.concurrency ?? c.concurrency ?? defaults.concurrency,
})

const runCase = (
	args: Args,
	c: EvalCase,
	settings: Settings,
	key: string,
	repoDir: string,
): Promise<CaseResult> => {
	const out = join(args.results, key)
	const runDir = join(out, "run")
	// A run left by a crash keeps its spend on the books but never mixes with the new one.
	if (existsSync(runDir))
		renameSync(runDir, join(out, `run.aborted-${DateTime.nowUnsafe().epochMilliseconds}`))
	mkdirSync(runDir, { recursive: true })
	const started = DateTime.nowUnsafe().epochMilliseconds
	const runnerArgs = [
		"scripts/security-audit-local.ts",
		repoDir,
		"--ref",
		c.sha,
		...Arr.flatMap(c.scope, (path) => ["--scope", path]),
		"--profile",
		settings.profile,
		"--budget",
		String(settings.budget),
		"--concurrency",
		String(settings.concurrency),
		"--out",
		runDir,
		...(args.discoveryModel === undefined ? [] : ["--discovery-model", args.discoveryModel]),
		...(args.validationModel === undefined ? [] : ["--validation-model", args.validationModel]),
		...(args.executor === undefined ? [] : ["--executor", args.executor]),
	]
	const log = join(out, "runner.log")
	writeFileSync(log, `bun ${Arr.join(runnerArgs, " ")}\n`)
	return new Promise((done) => {
		const child = spawn("bun", runnerArgs, { cwd: AI_DIR, stdio: ["ignore", "pipe", "pipe"] })
		const append = (chunk: Buffer) => writeFileSync(log, chunk, { flag: "a" })
		child.stdout.on("data", append)
		child.stderr.on("data", append)
		const stopped = new Set<string>()
		const progress = setInterval(() => {
			const events = readJsonLines(join(runDir, "events.jsonl"))
			const m = metricsOf({ status: "running", events, findings: [], wallClockSeconds: 0 })
			const spent = spentUsd(args.results)
			console.log(
				`  ${key}: ${m.invocations} invocations, $${m.costUsd.toFixed(2)}, ${Num.round(Num.divideUnsafe(Num.subtract(DateTime.nowUnsafe().epochMilliseconds, started), 60_000), 0)}m; directory spend $${spent.toFixed(2)}`,
			)
			if (spent > args.capUsd && !stopped.has("cap")) {
				stopped.add("cap")
				console.log(`  ${key}: stopping, spend $${spent.toFixed(2)} passed the $${args.capUsd} cap`)
				child.kill("SIGTERM")
			}
		}, POLL_MS)
		child.on("close", (code) => {
			clearInterval(progress)
			const findings = readFindings(runDir)
			const result: CaseResult = {
				key,
				case: c,
				profile: settings.profile,
				budget: settings.budget,
				exitCode: code ?? 1,
				metrics: metricsOf({
					status: stopped.has("cap") ? "stopped_at_cap" : readStatus(runDir),
					events: readJsonLines(join(runDir, "events.jsonl")),
					findings,
					wallClockSeconds: Num.divideUnsafe(
						Num.subtract(DateTime.nowUnsafe().epochMilliseconds, started),
						1000,
					),
				}),
				locationMatches: locationMatches(findings, c.bugs),
				models: { discovery: args.discoveryModel ?? null, validation: args.validationModel ?? null },
			}
			writeFileSync(join(out, "result.json"), `${encodePrettyJson(result)}\n`)
			done(result)
		})
	})
}

const loadGrades = (path: string): Grades =>
	existsSync(path) ? decodeGrades(decodeJson(readFileSync(path, "utf8"))) : { bugs: [], spotChecks: [] }

const writeSummary = (args: Args) => {
	const results = loadResults(args.results)
	const grades = loadGrades(args.grades)
	const runs = Arr.map(results, (r) => scoreRun(r, readFindings(join(args.results, r.key, "run")), grades))
	const byLanguage = aggregate(runs, (r) => `${r.corpus}/${r.language}`)
	const byCorpus = aggregate(runs, (r) => r.corpus)
	const total = aggregate(runs, () => "all")
	writeFileSync(
		join(args.results, "results.json"),
		`${encodePrettyJson({ generatedAt: DateTime.formatIso(DateTime.nowUnsafe()), byLanguage, byCorpus, total, runs })}\n`,
	)
	const summary = Arr.join(
		[
			"# Security audit eval",
			`Generated ${DateTime.formatIso(DateTime.nowUnsafe())} from ${results.length} runs; grades from ${args.grades}.`,
			"## By language",
			renderTable(byLanguage),
			"## By corpus",
			renderTable([...byCorpus, ...total]),
			"## Runs",
			renderRuns(runs),
			"## Location suggestions (ungraded aid)",
			...Arr.map(
				results,
				(r) =>
					`- ${r.key}: ${
						Arr.join(
							Arr.map(
								r.locationMatches,
								(m) =>
									`${m.bug} <- ${m.fingerprint} [${m.verdict}] ${Arr.join(m.files, ", ")}`,
							),
							"; ",
						) || "none"
					}`,
			),
		],
		"\n\n",
	)
	writeFileSync(join(args.results, "summary.md"), `${summary}\n`)
	console.log(renderTable([...byLanguage, ...total]))
}

type Settings = { readonly profile: Profile; readonly budget: number; readonly concurrency: number }

/** One case under its claim: skip a finished key, check the cap and the repository, then run. */
const runClaimed = async (args: Args, c: EvalCase, settings: Settings, key: string) => {
	const existing = loadResults(args.results)
	if (Arr.some(existing, (r) => r.key === key)) {
		console.log(`skip ${key}: already has a result`)
		return
	}
	const spent = spentUsd(args.results)
	const estimate = estimateCost(
		settings.budget,
		Arr.map(existing, (r) => r.metrics),
		args.perInvocationUsd,
	)
	if (!fitsCap(spent, estimate, args.capUsd)) {
		console.log(
			`stop before ${key}: spent $${spent.toFixed(2)} + estimated $${estimate.toFixed(2)} exceeds the $${args.capUsd} cap`,
		)
		return
	}
	console.log(
		`run ${key} (${settings.profile}, budget ${settings.budget}); spent $${spent.toFixed(2)}, estimate $${estimate.toFixed(2)}`,
	)
	const repo = ensureRepo(args.repos, c)
	if (repo.error !== undefined) {
		console.log(`skip ${key}: ${repo.error}`)
		return
	}
	if (args.dryRun) return
	const result = await runCase(args, c, settings, key, repo.dir)
	console.log(
		`done ${key}: ${result.metrics.status}, ${result.metrics.invocations} invocations, $${result.metrics.costUsd.toFixed(2)}, ${result.metrics.confirmed}/${result.metrics.needsValidation}/${result.metrics.rejected} C/NV/R`,
	)
}

const main = async () => {
	const args = parseArgs(process.argv.slice(2))
	mkdirSync(args.results, { recursive: true })
	if (args.scoreOnly) return writeSummary(args)
	if (!args.dryRun && !process.env.OPENROUTER_API_KEY) {
		console.error("OPENROUTER_API_KEY is not set; run under `infisical run --env dev --`.")
		return process.exit(1)
	}
	const files = Arr.map(args.caseFiles, (path) => decodeCaseFile(decodeJson(readFileSync(path, "utf8"))))
	const queue = Arr.flatMap(files, (file) =>
		Arr.map(
			Arr.filter(file.cases, (c) => args.only === null || args.only.has(c.id)),
			(c) => ({ c, settings: settingsFor(args, file.defaults, c) }),
		),
	)
	// Sequential on purpose: each run already fans out to its own agents, and the cap is checked
	// against real spend before every launch and while each run is in flight.
	await queue.reduce<Promise<void>>(
		(previous, { c, settings }) =>
			previous.then(() => {
				const key = args.variant === undefined ? c.id : `${c.id}@${args.variant}`
				if (!args.dryRun && !claim(args.results, key)) {
					console.log(`skip ${key}: claimed by another harness (${key}.claim)`)
					return undefined
				}
				// Every exit after the claim, early or not, releases it.
				return runClaimed(args, c, settings, key).finally(() => {
					if (!args.dryRun) release(args.results, key)
				})
			}),
		Promise.resolve(),
	)
	writeSummary(args)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	void main()
}
