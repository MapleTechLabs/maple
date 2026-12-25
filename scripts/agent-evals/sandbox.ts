import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve as absolute } from "node:path"

const linksIn = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry)
		const stat = lstatSync(path)
		return stat.isSymbolicLink() ? [path] : stat.isDirectory() ? linksIn(path) : []
	})

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false

const contains = (folder: string, real: string) => real === folder || real.startsWith(`${folder}/`)

/** The real location of `path`, or of its nearest parent that exists. */
const resolve = (path: string): string => {
	if (existsSync(path)) return realpathSync(path)
	// A dangling link: writing to it would create its target, wherever that is.
	if (isLink(path)) throw new Error(`${path} is a link to nothing`)
	return resolve(dirname(path))
}

/**
 * Every write and delete of the harness goes through here, so none can land outside `folder`.
 * A `folder` inside one of the real paths in `forbidden` is refused before anything is created.
 */
export const sandbox = (folder: string, forbidden: ReadonlyArray<string> = []) => {
	const wanted = resolve(absolute(folder))
	const inside = forbidden.find((path) => contains(path, wanted))
	if (inside !== undefined) throw new Error(`${folder} must be outside ${inside}`)
	mkdirSync(absolute(folder), { recursive: true })
	const root = realpathSync(folder)
	/** `path`, once its real location is known to be inside. */
	const own = (path: string): string => {
		const real = resolve(path)
		if (!contains(root, real)) throw new Error(`${path} resolves to ${real}, outside ${root}`)
		return path
	}
	return {
		root,
		own,
		save: (path: string, text: string) => writeFileSync(own(path), text),
		discard: (path: string) => rmSync(own(path), { recursive: true, force: true }),
		/** Throws when any link under `dir` leads out, a package manager's shared store included. */
		assertContained: (dir: string) => {
			for (const link of linksIn(own(dir))) own(link)
		},
	}
}

/** Claude Code settings for one run in `dir`, by someone whose home folder is `home`. */
export const settings = (dir: string, home: string) =>
	JSON.stringify({
		// The shell gets no network, nothing from the home folder and writes only in its own folder.
		sandbox: {
			enabled: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			network: { allowedDomains: [] },
			filesystem: {
				allowWrite: [dir],
				denyRead: [home],
			},
		},
		// The sandbox lets a shell talk to the keychain service, so the command for it is refused by name.
		permissions: {
			deny: ["Read(~/**)", "Edit(~/**)", "Bash(security:*)", "Bash(/usr/bin/security:*)"],
		},
	})
