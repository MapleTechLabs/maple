/** Finds the `npm install` commands a page or skill tells a reader to run. */

const COMMAND = /(?:^|[`"'])[ \t]*(?:\$ )?npm (?:install|i|add)[ \t]+([^`"'<\n]+)/gm
const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+(?:@[\w.^~*-]+)?$/
const FLAG = /^--?[a-z-]+$/

/**
 * The arguments of every `npm install` that names packages, one string per command. Reads Markdown,
 * Astro and TypeScript sources alike: a command starts a line or a string, `\` continues it (`\\` in
 * a template literal), and `#`, `&&`, `;` or `|` ends it. Global installs and commands with
 * placeholders are left out, because neither resolves against a project.
 */
export const installCommands = (source: string): ReadonlyArray<string> => {
	const joined = source.replace(/\\{1,2}\r?\n\s*/g, " ")
	const found = new Set<string>()
	for (const [, raw = ""] of joined.matchAll(COMMAND)) {
		const args = raw
			.replace(/\s#.*|&&.*|[;|].*/, "")
			.trim()
			.split(/\s+/)
		const isInstall = args.every((arg) => PACKAGE.test(arg) || FLAG.test(arg))
		const isGlobal = args.some((arg) => arg === "-g" || arg === "--global")
		if (isInstall && !isGlobal && args.some((arg) => !arg.startsWith("-"))) found.add(args.join(" "))
	}
	return [...found]
}
