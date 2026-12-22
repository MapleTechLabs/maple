/** Which typecheck programs a set of changed files needs, for `scripts/check-changed.ts`. */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

/** The nearest directory above `path` whose package.json has a typecheck script. */
export const workspaceOf = (root: string, path: string): string | null => {
	const dir = dirname(path)
	if (dir === ".") return null
	const manifest = join(root, dir, "package.json")
	return existsSync(manifest) && /"typecheck"\s*:/.test(readFileSync(manifest, "utf8"))
		? dir
		: workspaceOf(root, dir)
}

// The root's own programs, as CI typechecks them; no workspace's typecheck covers these files.
const PROGRAMS = [
	{ tsconfig: "scripts/tsconfig.json", covers: /^scripts\/.*\.ts$/ },
	{
		tsconfig: "tsconfig.alchemy.json",
		covers: /^(?:(?:apps\/[^/]+\/)?alchemy\.run\.ts|test\/alchemy\/.*\.ts|tsconfig\.alchemy\.json)$/,
	},
]

/** The root tsconfigs that cover any of `paths`. */
export const programsOf = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
	PROGRAMS.filter(({ covers }) => paths.some((path) => covers.test(path))).map(({ tsconfig }) => tsconfig)
