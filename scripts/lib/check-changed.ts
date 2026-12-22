/** Which typecheck programs a set of changed files needs, for `scripts/check-changed.ts`. */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * The nearest directory above `path` whose package.json has a typecheck script, or null when that
 * script is not TypeScript's: the ingest gateway's is a Rust build, which CI leaves out as well.
 */
export const workspaceOf = (root: string, path: string): string | null => {
	const dir = dirname(path)
	if (dir === ".") return null
	const manifest = join(root, dir, "package.json")
	const script = existsSync(manifest)
		? /"typecheck"\s*:\s*"([^"]*)"/.exec(readFileSync(manifest, "utf8"))?.[1]
		: undefined
	if (script === undefined) return workspaceOf(root, dir)
	return script.startsWith("cargo") ? null : dir
}

/** Files that can change what a typecheck reports: sources, and the configs that set them up. */
export const isTypechecked = (path: string): boolean =>
	/\.[cm]?[jt]sx?$|(?:^|\/)(?:package|tsconfig[^/]*)\.json$/.test(path)

/** Root files that every workspace depends on, so no selection of workspaces covers a change to them. */
export const isWholeRepo = (path: string): boolean => /^(?:package\.json|bun\.lock|turbo\.json)$/.test(path)

// The root's own programs, as CI typechecks them; no workspace's typecheck covers these files.
const PROGRAMS = [
	// Its tsconfig extends the alchemy one.
	{
		tsconfig: "scripts/tsconfig.json",
		covers: /^(?:scripts\/(?:.*\.ts|tsconfig\.json)|tsconfig\.alchemy\.json)$/,
	},
	{
		tsconfig: "tsconfig.alchemy.json",
		covers: /^(?:(?:apps\/[^/]+\/)?alchemy\.run\.ts|test\/alchemy\/.*\.ts|tsconfig\.alchemy\.json)$/,
	},
]

/** The root tsconfigs that cover any of `paths`. */
export const programsOf = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
	PROGRAMS.filter(({ covers }) => paths.some((path) => covers.test(path))).map(({ tsconfig }) => tsconfig)
