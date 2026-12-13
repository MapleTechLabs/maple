#!/usr/bin/env bun
/**
 * Rewrites scripts/oxlint-plugins/undefined-map-baseline.json: how many hand-written `undefined`
 * maps each file may keep while the repo moves to `Option` (`maple/no-manual-undefined-map`).
 * Run it in a PR that converts a folder: `MAPLE_UNDEFINED_MAP_BASELINE=off bunx oxlint -c
 * .oxlintrc.effect.json --fix <folder>` (the whole config: `-A all` makes the fix delete other
 * rules' disable comments as unused), oxfmt the changed files, commit, then this. Delete it, the
 * JSON and the allowance in maple.mjs once the list is empty.
 *
 * A file is listed with its count, which lint holds it to exactly, so the count only falls. The
 * exception is a file an open pull request changes the count of: it is listed as `[least, most]`
 * over this tree and each merge with it. That pull request's checks may have passed before the
 * rule or a conversion landed, and CI lints the merge, so without the room it would turn main red.
 * `--allow-increase` is for a rule change that finds more, never for new code.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Number as Num, Array as Arr, Record as Rec, Schema, String as Str } from "effect"

const RULE = "maple/no-manual-undefined-map"
const root = join(import.meta.dir, "..")
const allowIncrease = process.argv.includes("--allow-increase")
// What `bun run lint` covers.
const TARGETS = ["alchemy.run.ts", "scripts", "test", "apps", "packages", "lib", "examples"]
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

const Baseline = Schema.Record(
	Schema.String,
	Schema.Union([Schema.Number, Schema.Tuple([Schema.Number, Schema.Number])]),
)
const Report = Schema.Struct({
	diagnostics: Schema.Array(
		Schema.Struct({ code: Schema.optional(Schema.String), filename: Schema.String }),
	),
})
const LintConfig = Schema.Struct({
	ignorePatterns: Schema.Array(Schema.String),
	overrides: Schema.Array(
		Schema.Struct({
			files: Schema.Array(Schema.String),
			rules: Schema.Record(Schema.String, Schema.Unknown),
		}),
	),
})
const OpenPulls = Schema.Array(Schema.Struct({ number: Schema.Number, headRefOid: Schema.String }))
const encodeJsonTabbed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: "\t" }))

const run = (command: ReadonlyArray<string>, cwd = root) => {
	const result = Bun.spawnSync([...command], {
		cwd,
		env: { ...process.env, MAPLE_UNDEFINED_MAP_BASELINE: "off" },
		stdout: "pipe",
		stderr: "pipe",
	})
	return {
		ok: result.exitCode === 0,
		code: result.exitCode,
		out: result.stdout.toString(),
		err: result.stderr.toString(),
	}
}

const fail = (message: string): never => {
	console.error(message)
	process.exit(1)
}

// Pull requests are merged with HEAD, so a conversion still in the working tree would be counted twice.
const BASELINE_PATH = "scripts/oxlint-plugins/undefined-map-baseline.json"
const status = run(["git", "status", "--porcelain", "--untracked-files=no"])
if (!status.ok) fail(`Could not read the state of the working tree:\n${status.err}`)
const dirty = Arr.filter(status.out.split("\n"), (line) => line !== "" && !line.endsWith(BASELINE_PATH))
if (dirty.length > 0)
	fail(
		`Commit your changes first: open pull requests are merged with HEAD, not the working tree.\n${dirty.slice(0, 10).join("\n")}`,
	)

// Only this rule, with the scope the real config gives it, so the same file works in a copy of the tree.
const realConfig = Schema.decodeUnknownSync(LintConfig)(
	Bun.JSONC.parse(readFileSync(join(root, ".oxlintrc.effect.json"), "utf8")),
)
const ruleConfig = encodeJsonTabbed({
	plugins: [],
	jsPlugins: [join(root, "scripts/oxlint-plugins/maple.mjs")],
	categories: { correctness: "off" },
	// As CI reads disable comments: the real config inherits this through `extends`.
	options: { respectEslintDisableDirectives: false },
	rules: { [RULE]: "error" },
	ignorePatterns: realConfig.ignorePatterns,
	overrides: Arr.map(
		Arr.filter(realConfig.overrides, (override) => RULE in override.rules),
		(override) => ({ files: override.files, rules: { [RULE]: override.rules[RULE] } }),
	),
})

/**
 * Sites per file under `cwd`, which holds the tree (or the changed part of one) to count, and the
 * files oxlint could not parse: those have no count, which is not the same as none.
 */
const countsIn = (
	cwd: string,
	targets: ReadonlyArray<string>,
): { readonly counts: Record<string, number>; readonly unread: ReadonlyArray<string> } => {
	const config = join(cwd, ".undefined-map-oxlintrc.json")
	writeFileSync(config, ruleConfig)
	const lint = run(
		[join(root, "node_modules/.bin/oxlint"), "-c", config, "--format", "json", ...targets],
		cwd,
	)
	rmSync(config)
	const { diagnostics } = Schema.decodeSync(Schema.fromJsonString(Report))(lint.out)
	const counts: Record<string, number> = {}
	const unread = new Set<string>()
	for (const { code, filename } of diagnostics) {
		const file = filename.replaceAll("\\", "/")
		// Only a parse or analysis failure comes without a rule code.
		if (code === undefined) unread.add(file)
		if (code === "maple(no-manual-undefined-map)") counts[file] = Num.increment(counts[file] ?? 0)
	}
	return { counts, unread: [...unread] }
}

/** Sites per changed file (none is a count too) in each open pull request, merged with this tree. Conflicts are skipped: they need a rebase, which lints again. */
const openPullCounts = (): ReadonlyArray<{
	readonly pull: number
	readonly counts: Record<string, number>
}> => {
	const listed = run([
		"gh",
		"pr",
		"list",
		"--state",
		"open",
		"--limit",
		"500",
		"--json",
		"number,headRefOid",
	])
	if (!listed.ok)
		fail(`Could not list open pull requests, which the baseline keeps room for:\n${listed.err}`)
	const pulls = Schema.decodeSync(Schema.fromJsonString(OpenPulls))(listed.out)
	if (pulls.length === 0) return []
	const fetched = run([
		"git",
		"fetch",
		"--quiet",
		"origin",
		...Arr.map(pulls, (pull) => `refs/pull/${pull.number}/head`),
	])
	if (!fetched.ok) fail(`Could not fetch the open pull requests:\n${fetched.err}`)
	// The real path: oxlint matches override globs against it, and macOS's tmpdir is a symlink.
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "undefined-map-pulls-")))
	const results = Arr.map(pulls, (pull) => {
		const merged = run(["git", "merge-tree", "--write-tree", "HEAD", pull.headRefOid])
		// 1 is a conflict; anything else (a missing object, a head that moved) must not read as "no sites".
		if (merged.code === 1) return { pull: pull.number, counts: {} }
		const tree = Str.trim(merged.out.split("\n")[0] ?? "")
		if (!merged.ok || tree === "") fail(`Could not merge #${pull.number} with HEAD:\n${merged.err}`)
		// NUL-separated: git quotes a path with a non-ASCII character otherwise.
		const diff = run([
			"git",
			"diff",
			"--name-only",
			"-z",
			"--no-renames",
			"--diff-filter=AM",
			"HEAD",
			tree,
		])
		if (!diff.ok) fail(`Could not list what #${pull.number} changes:\n${diff.err}`)
		const paths = diff.out.split("\0")
		// A pull request that rewrites the baseline brings its own allowances: a window here would
		// only make its entries conflict.
		if (paths.includes(BASELINE_PATH)) return { pull: pull.number, counts: {} }
		const changed = Arr.filter(
			paths,
			(file) =>
				SOURCE.test(file) &&
				Arr.some(TARGETS, (target) => file === target || file.startsWith(`${target}/`)),
		)
		if (changed.length === 0) return { pull: pull.number, counts: {} }
		const copy = join(scratch, String(pull.number))
		for (const file of changed) {
			mkdirSync(dirname(join(copy, file)), { recursive: true })
			const blob = run(["git", "cat-file", "blob", `${tree}:${file}`])
			if (!blob.ok) fail(`Could not read ${file} from #${pull.number}:\n${blob.err}`)
			writeFileSync(join(copy, file), blob.out)
		}
		const { counts: linted, unread } = countsIn(copy, ["."])
		// Its own checks fail on a file that does not parse, so it cannot merge as it is.
		if (unread.length > 0) return { pull: pull.number, counts: {} }
		return {
			pull: pull.number,
			counts: Rec.fromEntries(Arr.map(changed, (file) => [file, linted[file] ?? 0] as const)),
		}
	})
	rmSync(scratch, { recursive: true, force: true })
	return results
}

const { counts: current, unread } = countsIn(root, TARGETS)
if (unread.length > 0)
	fail(`oxlint could not read these files, so their sites cannot be counted:\n${unread.join("\n")}`)
const baselineFile = join(root, BASELINE_PATH)
const previous = Rec.map(
	Schema.decodeSync(Schema.fromJsonString(Baseline))(readFileSync(baselineFile, "utf8")),
	(allowance) => (typeof allowance === "number" ? allowance : allowance[1]),
)

const grew = Arr.filter(Rec.toEntries(current), ([file, count]) => count > (previous[file] ?? 0))
if (grew.length > 0 && !allowIncrease) {
	console.error(
		"These files gained hand-written `undefined` maps. Convert them (`bunx oxlint -c .oxlintrc.effect.json --fix <file>`) instead of growing the baseline:\n",
	)
	for (const [file, count] of grew.slice(0, 40))
		console.error(`  ${file}: ${previous[file] ?? 0} → ${count}`)
	if (grew.length > 40) console.error(`  … and ${Num.subtract(grew.length, 40)} more`)
	process.exit(1)
}

const windows: Record<string, readonly [least: number, most: number]> = Rec.map(
	current,
	(count) => [count, count] as const,
)
const held: Array<string> = []
for (const { pull, counts } of openPullCounts()) {
	for (const [file, count] of Rec.toEntries(counts)) {
		const own = current[file] ?? 0
		if (count === own) continue
		held.push(`  #${pull}  ${file}: ${own} → ${count}`)
		// Each pull request's change is added to the others': two of them may land in the same file.
		const [least, most] = windows[file] ?? [own, own]
		windows[file] = [
			Num.ReducerMax.combine(0, Num.sum(least, Num.ReducerMin.combine(0, Num.subtract(count, own)))),
			Num.sum(most, Num.ReducerMax.combine(0, Num.subtract(count, own))),
		]
	}
}

const sorted = Rec.fromEntries(
	Arr.map(
		Rec.toEntries(windows).sort(([a], [b]) => Str.localeCompare(b)(a)),
		([file, [least, most]]) => [file, least === most ? least : [least, most]] as const,
	),
)
// A window on one line, as oxfmt prints it.
const WINDOW = /\[\s+(\d+),\s+(\d+)\s+\]/g
writeFileSync(baselineFile, `${encodeJsonTabbed(sorted).replace(WINDOW, "[$1, $2]")}\n`)

const total = (counts: Record<string, number>) =>
	Arr.reduce(Rec.values(counts), 0, (sum, count) => Num.sum(sum, count))
const mostOf = Rec.map(windows, ([, most]) => most)
console.log(
	`undefined-map baseline: ${total(previous)} → ${total(mostOf)} tolerated sites in ${Rec.keys(sorted).length} files (${total(current)} in this tree)`,
)
if (held.length > 0) console.log(`Room kept for open pull requests:\n${held.join("\n")}`)
