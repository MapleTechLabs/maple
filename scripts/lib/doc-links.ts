import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"

// Bun's parser decides what is code or a comment. Code is escaped in the output, so its links never match.
const render = (markdown: string) => Bun.markdown.html(markdown).replace(/<!--[\s\S]*?-->/g, "")

const decodeEntities = (text: string) =>
	text
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&amp;", "&")

const isExternal = (target: string) => /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)

/** The relative links and images of a Markdown file. External URLs are skipped. */
export const docLinks = (markdown: string): ReadonlyArray<string> =>
	[...render(markdown).matchAll(/<(?:a|img|source)\b[^>]*?\s(?:href|src|srcset)="([^"\s]+)"/g)]
		.map(([, target = ""]) => decodeEntities(target))
		.filter((target) => !isExternal(target))

/** The fragment GitHub gives each heading, with `-1`, `-2` for repeats, plus explicit HTML ids. */
export const headingAnchors = (markdown: string): ReadonlySet<string> => {
	const html = render(markdown)
	const anchors = new Set(
		[...html.matchAll(/<[a-z][^>]*?\s(?:id|name)="([^"]+)"/g)].map(([, id = ""]) => id.toLowerCase()),
	)
	for (const [, heading = ""] of html.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/g)) {
		const slug = decodeEntities(heading.replace(/<[^>]+>/g, ""))
			.trim()
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
			.replaceAll(" ", "-")
		let unique = slug
		for (let repeat = 1; anchors.has(unique); repeat++) unique = `${slug}-${repeat}`
		anchors.add(unique)
	}
	return anchors
}

// A trailing newline ends the last line, it does not start another.
const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length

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
		return Math.max(Number(lines[1]), Number(lines[2] ?? 0)) > lineCount(text)
			? "line past the end of the file"
			: undefined
	if (!absolute.endsWith(".md")) return undefined
	return headingAnchors(text).has(decodeURIComponent(fragment).toLowerCase())
		? undefined
		: "missing heading"
}

export const deadLinks = (root: string, files: ReadonlyArray<string>): ReadonlyArray<string> =>
	files.flatMap((file) =>
		docLinks(readFileSync(join(root, file), "utf8")).flatMap((target) => {
			const problem = linkProblem(root, file, target)
			return problem === undefined ? [] : [`${file}: ${target} (${problem})`]
		}),
	)

export const markdownFiles = (root: string, dir: string): ReadonlyArray<string> =>
	readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".md"))
		.map((name) => join(dir, name))
		.toSorted()
