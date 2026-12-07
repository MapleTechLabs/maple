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
// Historical 2-worker measurements for reference:
// - Backend: 1.6 -> 2.0 -> 2.6 -> 2.9 -> 3.5 (14 shards, median 105s, outlier shards 188-197s
//   on run 47804387002); at 3 workers, 2.4 yields 9 shards with headroom under 240s.
// - Web: 0.9 at 2 workers (6 shards, 129-188s on run 47804387002); at 4 workers, 0.6 yields 4 shards.
// - AI: 1.5 at 2 workers (3 shards, 172-203s; only 7/202 files boot PGlite); at 4 workers, 1.1 yields 2 shards.
// - API: 3.1 at 2 workers (3 shards, med 133s); at 3 workers, 2.4 yields 2 shards.
// - Small lanes: 6 lanes took 1-48s each (112s combined on run 47804387002); at 4 workers,
//   0.3s/file and 2s startup pack them into 3 lanes.
const SECONDS_PER_FILE = new Map([
	["@maple/web", 0.6],
	["@maple/api", 2.4],
	["@maple/backend", 2.4],
	["@maple/ai", 1.1],
	["@maple/views", 0.35],
	["@maple/query-engine", 0.25],
	["@maple/ui", 0.3],
	["@maple/domain", 0.25],
	["@maple/cli", 0.2],
])
const DEFAULT_SECONDS_PER_FILE = 0.3
// PGlite-heavy suites fork one WASM Postgres per worker (~1.5-2 GiB peak RSS each); cap at 3
// on 16 GiB runners so OOM stays impossible while cutting shard count and org queue pressure.
const MAX_WORKERS = new Map([
	["@maple/backend", 3],
	["@maple/api", 3],
])
const DEFAULT_MAX_WORKERS = 4
// Each lane pays ~30s of setup plus a runner slot (org concurrency cap is 20), so fewer, fuller lanes win.
export const TARGET_SECONDS = 140
// Per Vitest invocation: Vite startup and Turbo overhead, paid once per suite.
const STARTUP_SECONDS = 2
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

export const suitesOf = (workspaces: ReadonlyArray<Workspace>, files: ReadonlyArray<string>): Array<Suite> =>
	workspaces
		// apps/ingest is Rust and has its own workflow.
		.filter((w) => w.testScript !== undefined && w.directory !== "apps/ingest")
		.map((w) => ({
			name: w.name,
			files: files.filter((f) => f.startsWith(`${w.directory}/`) && TEST_FILE.test(f)).length,
			vitest: w.testScript?.includes("vitest run") ?? false,
			browserWorkspace: w.browser ? w.directory : "",
		}))

/**
 * Workspaces whose tests a diff can change: the owners of changed files, the
 * `$TURBO_ROOT$` inputs a test task declares, and everything depending on them.
 * `undefined` means "all": a changed file outside every workspace may be read by any.
 */
export const affectedWorkspaces = (
	workspaces: ReadonlyArray<Workspace>,
	changed: ReadonlyArray<string>,
	rootInputs: ReadonlyArray<readonly [workspace: string, glob: string]>,
): ReadonlySet<string> | undefined => {
	const owners = new Set<string>()
	for (const file of changed) {
		if (INERT.some((re) => re.test(file))) continue
		for (const [workspace, glob] of rootInputs) if (new Bun.Glob(glob).match(file)) owners.add(workspace)
		const owner = workspaces.find((w) => file.startsWith(`${w.directory}/`))
		if (owner === undefined) return undefined
		owners.add(owner.name)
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
		const workers = MAX_WORKERS.get(suite.name) ?? DEFAULT_MAX_WORKERS
		for (let index = 1; index <= shards; index++) {
			lanes.push({
				name: `${suite.name}-${index}-of-${shards}`,
				filters: [suite.name],
				args: [`--shard=${index}/${shards}`, `--maxWorkers=${workers}`],
				"bun-filters": [],
				"estimated-seconds": weight / shards + STARTUP_SECONDS,
				"browser-workspace": suite.browserWorkspace,
			})
		}
	}
	// First-fit decreasing; a lane never runs two test runners at once (Turbo concurrency=1).
	lanes.push(...pack(small, [`--maxWorkers=${DEFAULT_MAX_WORKERS}`]))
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
