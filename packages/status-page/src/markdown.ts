import { escapeHtml } from "@maple/strings"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { safeUrl } from "./escape"

// Incident update text: paragraphs, bullet and numbered lists, **bold**, *italic*, `code`,
// [links](https://...) and bare URLs. Everything else is escaped text; no raw HTML passes.

/** A run of an update's text. A link's `href` is always an absolute http(s) URL. */
export type UpdateInline =
	| { readonly _tag: "Text"; readonly text: string }
	| { readonly _tag: "Code"; readonly text: string }
	| { readonly _tag: "Link"; readonly href: string; readonly label: string }
	| { readonly _tag: "Strong"; readonly children: ReadonlyArray<UpdateInline> }
	| { readonly _tag: "Em"; readonly children: ReadonlyArray<UpdateInline> }

type BlockKind = "p" | "ul" | "ol"

/** A paragraph's lines, or a list's items. */
export interface UpdateBlock {
	readonly kind: BlockKind
	readonly lines: ReadonlyArray<ReadonlyArray<UpdateInline>>
}

/** A block still being filled; see `parseUpdateBody`. */
interface OpenBlock {
	readonly kind: BlockKind
	readonly lines: Array<string>
}

/** The longest update body allowed. A longer line is not parsed for inline marks, only escaped. */
const MAX_INLINE_CHARS = 20_000

// The link label and target are length-capped, so a `[` with no link after it costs a fixed amount
// of matching instead of a scan to the end of the line.
const INLINE =
	/`([^`\n]+)`|\[([^\]\n]{1,500})\]\(([^\s)]{1,2000})\)|(https?:\/\/[^\s<>"]+)|\*\*([^*\n]+)\*\*|(?<![\w*])\*([^*\s][^*\n]*)\*(?![\w*])/gu

const text = (value: string): UpdateInline => ({ _tag: "Text", text: value })

const link = (target: string, label: string): UpdateInline | null => {
	const href = safeUrl(target, ["https:", "http:"])
	return href === null ? null : { _tag: "Link", href, label }
}

/** Sentence punctuation after a bare URL, which is not part of it. */
const trailing = (url: string): string =>
	(Str.includes("(")(url) ? /[.,;:!?]+$/u : /[.,;:!?)]+$/u).exec(url)?.[0] ?? ""

const bareLink = (bare: string): ReadonlyArray<UpdateInline> => {
	const tail = trailing(bare)
	const url = Str.slice(0, Num.subtract(bare.length, tail.length))(bare)
	return [link(url, url) ?? text(url), text(tail)]
}

const inline = (line: string): ReadonlyArray<UpdateInline> => {
	if (line.length > MAX_INLINE_CHARS) return [text(line)]
	const matches = Arr.fromIterable(Str.matchAll(INLINE)(line))
	const endOf = (match: RegExpMatchArray | undefined): number =>
		match === undefined ? 0 : Num.sum(match.index ?? 0, match[0].length)
	const runs = Arr.flatMap(matches, (match, index): ReadonlyArray<UpdateInline> => {
		const [whole, code, label, target, bare, strong, em] = match
		const before = text(Str.slice(endOf(matches[Num.decrement(index)]), match.index)(line))
		if (code !== undefined) return [before, { _tag: "Code", text: code }]
		if (label !== undefined && target !== undefined) return [before, link(target, label) ?? text(whole)]
		if (bare !== undefined) return [before, ...bareLink(bare)]
		if (strong !== undefined) return [before, { _tag: "Strong", children: inline(strong) }]
		if (em !== undefined) return [before, { _tag: "Em", children: inline(em) }]
		return [before, text(whole)]
	})
	return Arr.filter(
		[...runs, text(Str.slice(endOf(matches.at(-1)))(line))],
		(run) => run._tag !== "Text" || run.text !== "",
	)
}

const classify = (line: string): { readonly kind: BlockKind; readonly text: string } => {
	const bullet = /^\s*[-*]\s+(.+)$/u.exec(line)?.[1]
	if (bullet !== undefined) return { kind: "ul", text: bullet }
	const numbered = /^\s*\d+[.)]\s+(.+)$/u.exec(line)?.[1]
	if (numbered !== undefined) return { kind: "ol", text: numbered }
	return { kind: "p", text: line }
}

/** An incident update's text as blocks: runs of lines of one kind; a blank line ends the run. */
export const parseUpdateBody = (body: string): ReadonlyArray<UpdateBlock> => {
	// Filled in place: copying the list for every line makes a body of many lines cost its square.
	const out: Array<OpenBlock> = []
	Arr.reduce(Str.split("\n")(Str.replaceAll("\r\n", "\n")(body)), false, (open, line) => {
		if (Str.trim(line) === "") return false
		const { kind, text: content } = classify(line)
		const last = open ? out.at(-1) : undefined
		const item = last?.lines.at(-1)
		// An indented line under a list item is that item's wrapped text, not a new paragraph.
		if (
			last !== undefined &&
			item !== undefined &&
			last.kind !== "p" &&
			kind === "p" &&
			/^\s/u.test(line)
		)
			last.lines[Num.decrement(last.lines.length)] = `${item} ${Str.trim(line)}`
		else if (last !== undefined && last.kind === kind) last.lines.push(content)
		else out.push({ kind, lines: [content] })
		return true
	})
	return Arr.map(out, ({ kind, lines }) => ({ kind, lines: Arr.map(lines, inline) }))
}

const renderInline = (run: UpdateInline): string => {
	switch (run._tag) {
		case "Text":
			return escapeHtml(run.text)
		case "Code":
			return `<code>${escapeHtml(run.text)}</code>`
		case "Link":
			return `<a href="${escapeHtml(run.href)}" rel="noopener nofollow ugc">${escapeHtml(run.label)}</a>`
		case "Strong":
			return `<strong>${renderLine(run.children)}</strong>`
		case "Em":
			return `<em>${renderLine(run.children)}</em>`
	}
}

const renderLine = (line: ReadonlyArray<UpdateInline>): string => Arr.join(Arr.map(line, renderInline), "")

const renderBlock = ({ kind, lines }: UpdateBlock): string =>
	kind === "p"
		? `<p>${Arr.join(Arr.map(lines, renderLine), "<br>")}</p>`
		: `<${kind}>${Arr.join(
				Arr.map(lines, (line) => `<li>${renderLine(line)}</li>`),
				"",
			)}</${kind}>`

/** An incident update's text as HTML: a small, safe subset of markdown with links. */
export const renderUpdateBody = (body: string): string =>
	Arr.join(Arr.map(parseUpdateBody(body), renderBlock), "")
