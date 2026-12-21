import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"

export interface DocLink {
	readonly target: string
	readonly line: number
}

const blank = (text: string) => text.replace(/[^\n]/g, " ")

/** Markdown with fenced blocks, comments and code spans blanked, so offsets and line numbers still hold. */
const prose = (markdown: string) =>
	markdown
		.replace(/^([ \t>]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t>]*\2[`~]*[ \t]*$|$(?![\s\S]))/gm, blank)
		.replace(/<!--[\s\S]*?-->/g, blank)
		.replace(/(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?[^`])\1(?!`)/g, blank)

const PATTERNS = [
	// [text](path "title") and [text](<path>), with one level of parentheses inside the path.
	/\]\(\s*(?:<([^>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
	// [label]: path
	/^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm,
	/<(?:a|img|source)\b[^>]*?\s(?:href|src|srcset)="([^"\s]+)"/g,
]

const isExternal = (target: string) => /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)

/** The relative links of a Markdown file. External URLs are skipped. */
export const docLinks = (markdown: string): ReadonlyArray<DocLink> => {
	const text = prose(markdown)
	return PATTERNS.flatMap((pattern) =>
		[...text.matchAll(pattern)].map((match) => ({
			target: match[1] ?? match[2] ?? "",
			line: text.slice(0, match.index).split("\n").length,
		})),
	)
		.filter(({ target }) => target !== "" && !isExternal(target))
		.toSorted((a, b) => a.line - b.line)
}

/** The fragment GitHub gives each heading, with `-1`, `-2` for repeats, plus explicit HTML ids. */
export const headingAnchors = (markdown: string): ReadonlySet<string> => {
	const anchors = new Set<string>()
	const visible = prose(markdown).split("\n")
	for (const [index, source] of markdown.split("\n").entries()) {
		for (const [, id = ""] of (visible[index] ?? "").matchAll(/\s(?:id|name)="([^"]+)"/g)) anchors.add(id)
		if (!/^ {0,3}#{1,6}\s/.test(visible[index] ?? "")) continue
		const slug = source
			.replace(/^ {0,3}#+\s+|\s+#*\s*$/g, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
			.replaceAll(" ", "-")
		let unique = slug
		for (let repeat = 1; anchors.has(unique); repeat++) unique = `${slug}-${repeat}`
		anchors.add(unique)
	}
	return anchors
}

/** Why a link in `file` (repo-relative) is dead, or `undefined` when it resolves. */
const linkProblem = (root: string, file: string, target: string): string | undefined => {
	const [path = "", fragment = ""] = target.split("#", 2)
	const clean = decodeURIComponent(path.replace(/\?.*$/, ""))
	const absolute =
		clean === ""
			? join(root, file)
			: clean.startsWith("/")
				? join(root, clean)
				: join(root, dirname(file), clean)
	if (relative(root, absolute).startsWith("..")) return "points outside the repository"
	if (!existsSync(absolute)) return "missing target"
	if (fragment === "") return undefined
	if (statSync(absolute).isDirectory()) return "directory has no anchors"
	const text = readFileSync(absolute, "utf8")
	const lines = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/.exec(fragment)
	if (lines)
		return Math.max(Number(lines[1]), Number(lines[2] ?? 0)) > text.split("\n").length
			? "line past the end of the file"
			: undefined
	if (!absolute.endsWith(".md")) return undefined
	return headingAnchors(text).has(decodeURIComponent(fragment).toLowerCase())
		? undefined
		: "missing heading"
}

export const deadLinks = (root: string, files: ReadonlyArray<string>): ReadonlyArray<string> =>
	files.flatMap((file) =>
		docLinks(readFileSync(join(root, file), "utf8")).flatMap(({ target, line }) => {
			const problem = linkProblem(root, file, target)
			return problem === undefined ? [] : [`${file}:${line} ${target} (${problem})`]
		}),
	)

export const markdownFiles = (root: string, dir: string): ReadonlyArray<string> =>
	readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".md"))
		.map((name) => join(dir, name))
		.toSorted()
