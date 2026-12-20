// Sizes CI test lanes from tracked test files and keeps only the suites a diff can reach.
// Vitest stays the authority on discovery and shard assignment; see docs/ci-performance.md.
import { $ } from "bun"
import path from "node:path"
import { arrayField, recordField, stringField, stringRecordField, strings } from "../lib/json-shape"

const ROOT = path.resolve(import.meta.dir, "../..")

// Vitest seconds/file on the 4-vCPU / 16 GiB ubuntu-latest runners, tuned against the
// 140s target (240s hard lane budget). Earlier measurements ran `--maxWorkers=2` (2-CPU
// container baseline); public ubuntu-latest provides 4 vCPUs, so PGlite-heavy suites
// (`@maple/backend`, `@maple/api`) run 3 forked workers (~6 GiB peak RSS) and pure-Node /
// light-DB suites (`@maple/web`, `@maple/ai`, small lanes) run 4 workers.
//
// Measured on PR #3311 run 47823321059:
// - Backend at 9 shards / 3 workers: 8/9 shards took 99-180s, but shard 2 hit 266s because
//   Vitest's sharding (by a hash of the file path) put ErrorsService.test.ts (147s) and six
//   AlertsService files (224s) into the same slice. 10 shards at 4 workers splits that cluster and uses all
//   4 vCPUs (~7 GiB peak RSS across 4 forks on the 16 GiB runner).
// - Web at 4 shards / 4 workers: 135-150s cold (down from 6 shards at 129-188s).
// - AI at 2 shards / 4 workers: 132s cold (down from 3 shards at 172-203s).
// - API at 2 shards / 3 workers: 141s and 222s cold; raising to 4 workers (matching backend)
//   gives shard 2 comfortable headroom under the 240s budget.
// - Small lanes at 4 workers: 3 lanes took 10s, 54s, 5s warm (155s cold); tighter defaults
//   pack them into 2 lanes.
//
// Re-measured on run 48774281317 (2026-12-11, cold) as lane seconds per tracked test file:
// - API at 2 shards: 135s and 241s, 376s over 91 files = 4.1s/file, so 3 shards. Shard 2 held
//   alerts (82s), dashboards (74s) and device-credentials (65s) and failed the budget on three PRs.
// - Backend at 10 shards: 78-244s, 1625s over 510 files = 3.2s/file, so 12 shards. Shard 2 held
//   ErrorsService.test.ts (197s, since split by describe block); shard 4 was already at 220s.
// - Small lanes on run 48777019599 (cold): 261s and 286s against estimates of 139s and 96s. Suites
//   under 4s matched the default; the entries below `@maple/ai` are the slowest suites (9s and
//   up), each set to its measured seconds per file.
const SECONDS_PER_FILE = new Map([
	["@maple/web", 0.6],
	["@maple/api", 4.1],
	["@maple/backend-platform", 0.5],
	["@maple/backend-testing", 3.2],
	["@maple/backend-core", 3.2],
	["@maple/backend-vcs", 3.2],
	["@maple/backend-integrations", 3.2],
	["@maple/backend-notifications", 3.2],
	["@maple/backend-errors", 3.2],
	["@maple/backend-observability", 3.2],
	["@maple/backend-alerting", 3.2],
	["@maple/backend-cost", 3.2],
	["@maple/backend-pr-review", 3.2],
	["@maple/backend-security", 3.2],
	["@maple/backend-lifecycle", 3.2],
	// Run 50492083283 took 234s for 124 AI files. Keep the suite sharded on cold runs.
	["@maple/ai", 1.9],
	["@maple/views", 0.33],
	["@maple/query-engine", 0.56],
	["@maple/ui", 0.4],
	["@maple/domain", 0.24],
	["@maple/cli", 0.19],
	["@maple/landing", 0.64],
	["@maple/web-data", 0.49],
	["@maple/local-ui", 0.53],
	["@maple/query-engine-integrations", 0.52],
	["@maple/chat-bot", 1.2],
	["@maple/alerting-core", 1],
	["@maple/alerting", 3.3],
	["@maple/pollers", 3.1],
	["@maple/security-audit-worker", 3.7],
	["@maple/db", 6.7],
	// Two files; local.test.ts starts real local servers and takes 44s of the suite's 45s.
	["@maple-dev/vite", 22],
])
const DEFAULT_SECONDS_PER_FILE = 0.2
// Every suite runs 4 workers across the 4-vCPU / 16 GiB ubuntu-latest runner (verified green on
// all 10 backend PGlite shards with <50% memory usage; 12 shards hold fewer files each).
const MAX_WORKERS = 4
// Each lane pays ~30s of setup plus a runner slot (org concurrency cap is 20), so fewer, fuller lanes win.
export const TARGET_SECONDS = 140
// Per Vitest invocation: Vite startup and Turbo overhead, paid once per suite.
const STARTUP_SECONDS = 1
export const MAX_LANES = 256

// Changes no test reads. Tests that read files outside their workspace declare
// them as `$TURBO_ROOT$` inputs in turbo.json.
const INERT = [/^docs\//, /^[^/]+\.md$/]

export interface Workspace {
	readonly name: string
	readonly directory: string
	readonly dependencies: ReadonlyArray<string>
	readonly testScript: string | undefined
	readonly browser: boolean
}

export interface Suite {
	readonly name: string
	readonly files: number
	readonly vitest: boolean
	readonly browserWorkspace: string
}

export interface Lane {
	readonly name: string
	readonly filters: Array<string>
	readonly args: ReadonlyArray<string>
	readonly "bun-filters": Array<string>
	"estimated-seconds": number
	"browser-workspace": string
}

interface PackageJson {
	readonly name: string
	readonly workspaces?: ReadonlyArray<string>
	readonly scripts?: Readonly<Record<string, string>>
	readonly dependencies?: Readonly<Record<string, string>>
	readonly devDependencies?: Readonly<Record<string, string>>
	readonly peerDependencies?: Readonly<Record<string, string>>
	readonly optionalDependencies?: Readonly<Record<string, string>>
}

const DEPENDENCY_FIELDS = [
	"scripts",
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const

const readPackageJson = async (file: string): Promise<PackageJson> => {
	const json: unknown = await Bun.file(path.join(ROOT, file)).json()
	const name = stringField(json, "name") ?? ""
	const fields = Object.fromEntries(
		DEPENDENCY_FIELDS.flatMap((key) => {
			const record = stringRecordField(json, key)
			return record === undefined ? [] : [[key, record] as const]
		}),
	)
	const workspaces = arrayField(json, "workspaces")
	return workspaces === undefined
		? { name, ...fields }
		: { name, workspaces: strings(workspaces), ...fields }
}

const changedFiles = (raw: string): ReadonlyArray<unknown> => {
	const parsed: unknown = JSON.parse(raw)
	return Array.isArray(parsed) ? parsed : []
}

export const trackedFiles = async (): Promise<ReadonlyArray<string>> =>
	(await $`git ls-files -z`.cwd(ROOT).text()).split("\0").filter(Boolean)

export const discoverWorkspaces = async (files: ReadonlyArray<string>): Promise<ReadonlyArray<Workspace>> => {
	const patterns = (await readPackageJson("package.json")).workspaces ?? []
	const include = patterns.filter((p) => !p.startsWith("!")).map((p) => new Bun.Glob(p))
	const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => new Bun.Glob(p.slice(1)))
	const manifests = files.filter((file) => /^[^/]+\/[^/]+\/package\.json$/.test(file))
	const workspaces = await Promise.all(
		manifests
			.map((file) => file.slice(0, -"/package.json".length))
			.filter((dir) => include.some((g) => g.match(dir)) && !exclude.some((g) => g.match(dir)))
			.map(async (directory) => {
				const pkg = await readPackageJson(`${directory}/package.json`)
				return {
					name: pkg.name,
					directory,
					dependencies: [
						pkg.dependencies,
						pkg.devDependencies,
						pkg.peerDependencies,
						pkg.optionalDependencies,
					].flatMap((deps) => Object.keys(deps ?? {})),
					testScript: pkg.scripts?.test,
					browser: "@vitest/browser-playwright" in (pkg.devDependencies ?? {}),
				}
			}),
	)
	return workspaces
}

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/

// These files are only collected with CLICKHOUSE_E2E or TINYBIRD_LOCAL_E2E
// enabled. The ordinary package lanes set neither. This only sizes shards.
const WAREHOUSE_E2E = /^(?:packages\/backend|apps\/api)\/.*\.(?:clickhouse|tinybird)\.e2e\.test\.ts$/

export const suitesOf = (workspaces: ReadonlyArray<Workspace>, files: ReadonlyArray<string>): Array<Suite> =>
	workspaces
		// apps/ingest is Rust and has its own workflow.
		.filter((w) => w.testScript !== undefined && w.directory !== "apps/ingest")
		.map((w) => ({
			name: w.name,
			files: files.filter(
				(f) => f.startsWith(`${w.directory}/`) && TEST_FILE.test(f) && !WAREHOUSE_E2E.test(f),
			).length,
			vitest: w.testScript?.includes("vitest run") ?? false,
			browserWorkspace: w.browser ? w.directory : "",
		}))

/**
 * Source changes reach owners, declared repo-root readers and all dependents.
 * Test entry points only reach their owners and declared readers.
 * `undefined` means "all": a changed file outside every workspace may be read by any.
 */
export const affectedWorkspaces = (
	workspaces: ReadonlyArray<Workspace>,
	changed: ReadonlyArray<string>,
	rootInputs: ReadonlyArray<readonly [workspace: string, glob: string]>,
): ReadonlySet<string> | undefined => {
	// Test entry points are local to the runner. A dependent consumes the
	// workspace's code, including shared test helpers, but never its test cases.
	const testOnly = new Set<string>()
	const owners = new Set<string>()
	for (const file of changed) {
		if (INERT.some((re) => re.test(file))) continue
		const affected = TEST_FILE.test(file) ? testOnly : owners
		for (const [workspace, glob] of rootInputs)
			if (new Bun.Glob(glob).match(file)) affected.add(workspace)
		const owner = workspaces.find((w) => file.startsWith(`${w.directory}/`))
		if (owner === undefined) return undefined
		affected.add(owner.name)
	}
	const dependents = new Map<string, Array<string>>()
	for (const w of workspaces)
		for (const dep of w.dependencies) dependents.set(dep, [...(dependents.get(dep) ?? []), w.name])
	const queue = [...owners]
	for (const name of queue) {
		for (const next of dependents.get(name) ?? []) {
			if (owners.has(next)) continue
			owners.add(next)
			queue.push(next)
		}
	}
	for (const name of testOnly) owners.add(name)
	return owners
}

/** `<pkg>#test` task inputs under the repo root, from turbo.json. */
export const turboRootInputs = async (): Promise<Array<readonly [string, string]>> => {
	const turbo: unknown = Bun.JSONC.parse(await Bun.file(path.join(ROOT, "turbo.json")).text())
	return Object.entries(recordField(turbo, "tasks") ?? {}).flatMap(([task, config]) => {
		const [workspace, name] = task.split("#")
		if (workspace === undefined || name !== "test") return []
		return (arrayField(config, "inputs") ?? [])
			.map(String)
			.filter((input) => input.startsWith("$TURBO_ROOT$/"))
			.map((input) => [workspace, input.slice("$TURBO_ROOT$/".length)] as const)
	})
}

const TARGET_WORKSPACES = {
	cli: ["@maple/cli", "@maple/local-ui"],
	workers: ["@maple/api", "@maple/ai"],
} as const

/**
 * Whether non-Vitest CI jobs (`local-checkpoint-native`, `workers-e2e`) are reachable
 * from the affected workspace set. `undefined` (root/base change) marks every target affected.
 */
export const affectedTargets = (
	affected: ReadonlySet<string> | undefined,
): Record<keyof typeof TARGET_WORKSPACES, boolean> => ({
	cli: affected === undefined || TARGET_WORKSPACES.cli.some((name) => affected.has(name)),
	workers: affected === undefined || TARGET_WORKSPACES.workers.some((name) => affected.has(name)),
})

const pack = (
	suites: ReadonlyArray<readonly [name: string, weight: number, vitest: boolean, browserWorkspace: string]>,
	args: ReadonlyArray<string>,
): Array<Lane> => {
	const groups: Array<Lane> = []
	// Pack browser suites first so they share lanes and avoid restoring Chromium on extra runners.
	const sorted = [...suites].sort((a, b) => {
		const aBrowser = a[3] !== "" ? 1 : 0
		const bBrowser = b[3] !== "" ? 1 : 0
		if (aBrowser !== bBrowser) return bBrowser - aBrowser
		return b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1
	})
	for (const [name, weight, vitest, browserWorkspace] of sorted) {
		const fits = (g: Lane) => g["estimated-seconds"] + weight <= TARGET_SECONDS
		// Prefer a lane with matching browser needs so Chromium stays concentrated on as few runners as possible.
		let group =
			(browserWorkspace !== ""
				? groups.find((g) => g["browser-workspace"] !== "" && fits(g))
				: groups.find((g) => g["browser-workspace"] === "" && fits(g))) ?? groups.find(fits)
		if (group === undefined) {
			group = {
				name: `small-${groups.length + 1}`,
				filters: [],
				args,
				"bun-filters": [],
				"estimated-seconds": 0,
				"browser-workspace": "",
			}
			groups.push(group)
		}
		group.filters.push(name)
		if (!vitest) group["bun-filters"].push(name)
		if (browserWorkspace !== "" && group["browser-workspace"] === "")
			group["browser-workspace"] = browserWorkspace
		group["estimated-seconds"] += weight
	}
	return groups
}

export const plan = (suites: ReadonlyArray<Suite>): { include: Array<Lane> } => {
	const lanes: Array<Lane> = []
	const small: Array<readonly [string, number, boolean, string]> = []
	for (const suite of [...suites].sort((a, b) => (a.name < b.name ? -1 : 1))) {
		const weight =
			Math.max(1, suite.files) * (SECONDS_PER_FILE.get(suite.name) ?? DEFAULT_SECONDS_PER_FILE)
		// Bun suites pack with the small Vitest suites but run without Vitest flags.
		if (!suite.vitest) {
			small.push([suite.name, weight + STARTUP_SECONDS, false, suite.browserWorkspace])
			continue
		}
		const shards = Math.ceil(weight / (TARGET_SECONDS - STARTUP_SECONDS))
		if (shards === 1) {
			small.push([suite.name, weight + STARTUP_SECONDS, true, suite.browserWorkspace])
			continue
		}
		for (let index = 1; index <= shards; index++) {
			lanes.push({
				name: `${suite.name}-${index}-of-${shards}`,
				filters: [suite.name],
				args: [`--shard=${index}/${shards}`, `--maxWorkers=${MAX_WORKERS}`],
				"bun-filters": [],
				"estimated-seconds": weight / shards + STARTUP_SECONDS,
				"browser-workspace": suite.browserWorkspace,
			})
		}
	}
	// First-fit decreasing; a lane never runs two test runners at once (Turbo concurrency=1).
	lanes.push(...pack(small, [`--maxWorkers=${MAX_WORKERS}`]))
	if (lanes.length > MAX_LANES)
		throw new Error(`Test matrix exceeds GitHub's ${MAX_LANES}-job limit; revise the runner budget`)
	return { include: lanes }
}

// CHANGED_FILES is a JSON array of paths; unset plans every suite.
if (import.meta.main) {
	const files = await trackedFiles()
	const workspaces = await discoverWorkspaces(files)
	const raw = process.env.CHANGED_FILES
	const affected = raw
		? affectedWorkspaces(workspaces, strings(changedFiles(raw)), await turboRootInputs())
		: undefined
	const suites = suitesOf(workspaces, files).filter((s) => affected === undefined || affected.has(s.name))
	const withTargets = process.argv.includes("--with-targets")
	const matrix = plan(suites)
	console.error(
		affected === undefined
			? "Planning every suite"
			: `Affected suites: ${suites.map((s) => s.name).join(", ") || "none"}`,
	)
	console.log(JSON.stringify(withTargets ? { ...matrix, targets: affectedTargets(affected) } : matrix))
}
