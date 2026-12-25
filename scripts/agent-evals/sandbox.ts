import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

const linksIn = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry)
		const stat = lstatSync(path)
		return stat.isSymbolicLink() ? [path] : stat.isDirectory() ? linksIn(path) : []
	})

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false

const contains = (folder: string, real: string) => real === folder || real.startsWith(`${folder}/`)

/** Where a write to the absolute `path` would land, step by step as the system does it, `..` and links included. */
const realTarget = (path: string, hops = 0): string => {
	if (hops > 32) throw new Error(`${path} is a loop of links`)
	return path.split("/").reduce((parent, step) => {
		if (step === "" || step === ".") return parent
		if (step === "..") return dirname(parent)
		const next = join(parent, step)
		if (existsSync(next)) return realpathSync(next)
		// A dangling link: writing to it creates its target. Joined as text, so its own `..` are walked too.
		if (!isLink(next)) return next
		const target = readlinkSync(next)
		return realTarget(target.startsWith("/") ? target : `${parent}/${target}`, hops + 1)
	}, "/")
}

/** Every write and delete of the harness goes through here, and stays in the new folder this makes. */
export const sandbox = (prefix: string) => {
	const root = realpathSync(mkdtempSync(prefix))
	/** `path`, once its real location is known to be inside, or inside `folder` when given. */
	const own = (path: string, folder = root): string => {
		const real = realTarget(resolve(path))
		if (!contains(folder, real)) throw new Error(`${path} resolves to ${real}, outside ${folder}`)
		return path
	}
	return {
		root,
		own,
		save: (path: string, text: string) => writeFileSync(own(path), text),
		discard: (path: string) => rmSync(own(path), { recursive: true, force: true }),
		/** Deletes what a run left. False when the system will not, say for a locked folder; a path outside throws. */
		cleanUp: (path: string): boolean => {
			const inside = own(path)
			try {
				rmSync(inside, { recursive: true, force: true })
				return true
			} catch {
				return false
			}
		},
		/** Throws when any link under `dir` leads out, a package manager's shared store included. */
		assertContained: (dir: string) => {
			for (const link of linksIn(own(dir))) {
				const real = realTarget(link)
				if (!contains(realpathSync(dir), real))
					throw new Error(`${link} resolves to ${real}, outside ${dir}`)
			}
		},
	}
}

/**
 * Paths the file tools were given that lead out of `dir`, relative ones from `cwd`. One that can no longer be
 * followed, say through a folder locked since, counts too: it may have led out when it was written.
 */
export const strayWrites = (dir: string, cwd: string, paths: ReadonlyArray<string>) =>
	paths.filter((path) => {
		const absolute = path.replace(/^~(?=\/|$)/, homedir())
		try {
			return !contains(
				realpathSync(dir),
				realTarget(absolute.startsWith("/") ? absolute : `${cwd}/${absolute}`),
			)
		} catch {
			return true
		}
	})

/** The text of a file a run left in `dir`, or undefined when it is missing, no plain file or leads out. */
export const readInside = (dir: string, path: string): string | undefined => {
	// Asked first because it throws for a locked folder, where existsSync would call the file missing.
	if (lstatSync(path, { throwIfNoEntry: false }) === undefined || !existsSync(path)) return undefined
	const real = realpathSync(path)
	if (!contains(realpathSync(dir), real)) return undefined
	// Opened without following links or waiting on a pipe. A second hard link could be a file from elsewhere.
	const file = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	const stat = fstatSync(file)
	const text = stat.isFile() && stat.nlink === 1 ? readFileSync(file, "utf8") : undefined
	closeSync(file)
	return text
}

/** Why `dir`/repo cannot be graded, or undefined. `git clone` makes no links in .git, so any link is refused. */
export const repositoryProblem = (dir: string): string | undefined => {
	const data = join(realpathSync(dir), "repo/.git")
	if (!existsSync(data) || realpathSync(data) !== data || !lstatSync(data).isDirectory())
		return "its .git is missing, a link or no folder"
	const [link] = linksIn(data)
	if (link !== undefined) return `its .git holds a link, ${link.slice(data.length + 1)}`
	const pointer = ["objects/info/alternates", "commondir"].find((path) => existsSync(join(data, path)))
	return pointer === undefined ? undefined : `its .git points to another repository, in ${pointer}`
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
