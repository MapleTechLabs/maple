import { cpSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { userGit } from "./evidence.ts"
import type { sandbox } from "./sandbox.ts"

export interface Edits {
	readonly removed: ReadonlyArray<string>
	readonly present: ReadonlyArray<string>
}

/** How the checkout `source` differs from HEAD, without the folder `except` and without what git ignores. */
export const uncommitted = (source: string, except: string): Edits => {
	const listed = (...args: ReadonlyArray<string>) =>
		userGit(source, ...args)
			.split("\0")
			// A path ending in a slash is another repository inside yours.
			.filter((path) => path !== "" && !path.endsWith("/") && !path.startsWith(`${except}/`))
	const changed = (filter: string) =>
		listed("diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", "HEAD")
	return {
		// Gone for git, though the disk may hold something else there now, such as a folder with ignored files.
		removed: changed("D"),
		present: [...changed("d"), ...listed("ls-files", "-z", "--others", "--exclude-standard")],
	}
}

/** Repeats `edits` of `source` in its copy `repo`, inside `box`. */
export const overlay = (
	box: Pick<ReturnType<typeof sandbox>, "own" | "discard">,
	source: string,
	repo: string,
	{ removed, present }: Edits,
) => {
	for (const path of removed) box.discard(join(repo, path))
	for (const path of present) {
		const stat = lstatSync(join(source, path), { throwIfNoEntry: false })
		// Never a whole folder: git names each file it does not ignore.
		if (stat?.isDirectory()) continue
		box.discard(join(repo, path))
		if (stat !== undefined)
			cpSync(join(source, path), box.own(join(repo, path)), { recursive: true, verbatimSymlinks: true })
	}
}
