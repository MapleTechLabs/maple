// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An incident update's message as the public page renders it (`renderUpdateBody`), so the editor
 * shows what visitors read. Foldkit set the markup as `innerHTML`; Effect UI has no raw HTML, so the
 * renderer's small tag set (paragraphs, lists, bold, italic, code, links) is read back into nodes.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { renderUpdateBody } from "@maple/status-page"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

/** The public page's update markup: paragraphs, lists, code and links. */
const UPDATE_BODY_CLASS =
	"space-y-2 text-sm text-foreground-soft [&_a]:text-primary [&_a]:underline [&_code]:font-mono [&_code]:text-xs [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5"

const ENTITIES: ReadonlyMap<string, string> = new Map([
	["amp", "&"],
	["lt", "<"],
	["gt", ">"],
	["quot", '"'],
	["#39", "'"],
	["#x27", "'"],
	["apos", "'"],
])

const decode = (text: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- a replacer callback, which effect/String.replace does not take
	text.replace(
		/&(#x?[0-9a-f]+|\w+);/gi,
		(entity: string, name: string) => ENTITIES.get(Str.toLowerCase(name)) ?? entity,
	)

const TAGS = ["p", "ul", "ol", "li", "strong", "em", "code", "a"] as const
type Tag = (typeof TAGS)[number]

/** A parsed element: its tag, attributes and children, or a run of text. */
type Node =
	| Readonly<{ _tag: "Text"; text: string }>
	| Readonly<{
			_tag: "Element"
			tag: Tag
			attributes: Readonly<Record<string, string>>
			children: ReadonlyArray<Node>
	  }>

const TOKEN = /<(\/?)(p|ul|ol|li|strong|em|code|a)((?:\s+[\w-]+="[^"]*")*)\s*>|([^<]+)/g
const ATTRIBUTE = /([\w-]+)="([^"]*)"/g

const isTag = (name: string): name is Tag => Arr.some(TAGS, (tag) => tag === name)

type Frame = { tag: Tag | null; attributes: Readonly<Record<string, string>>; children: Array<Node> }

/** The renderer's markup as a tree; it only nests well-formed tags of its own set. */
export const parseUpdateBody = (html: string): ReadonlyArray<Node> => {
	const root: Frame = { tag: null, attributes: {}, children: [] }
	const stack: Array<Frame> = [root]
	Arr.forEach(Arr.fromIterable(Str.matchAll(TOKEN)(html)), (match) => {
		const top = stack[Num.decrement(stack.length)] ?? root
		const text = match[4]
		if (text !== undefined) {
			top.children.push({ _tag: "Text", text: decode(text) })
			return
		}
		const name = match[2] ?? ""
		if (!isTag(name)) return
		if (match[1] === "/") {
			if (stack.length > 1 && top.tag === name) {
				stack.pop()
				const parent = stack[Num.decrement(stack.length)] ?? root
				parent.children.push({
					_tag: "Element",
					tag: name,
					attributes: top.attributes,
					children: top.children,
				})
			}
			return
		}
		const attributes = Rec.fromEntries(
			Arr.map(
				Arr.fromIterable(Str.matchAll(ATTRIBUTE)(match[3] ?? "")),
				(pair) => [pair[1] ?? "", decode(pair[2] ?? "")] as const,
			),
		)
		stack.push({ tag: name, attributes, children: [] })
	})
	return root.children
}

const element = <M>(h: Html.H<M>, tag: Tag) => {
	switch (tag) {
		case "p":
			return h.p
		case "ul":
			return h.ul
		case "ol":
			return h.ol
		case "li":
			return h.li
		case "strong":
			return h.strong
		case "em":
			return h.em
		case "code":
			return h.code
		case "a":
			return h.a
	}
}

const render = <M>(h: Html.H<M>, node: Node): View.Content<M> | string =>
	node._tag === "Text"
		? node.text
		: element(h, node.tag)
				.attrs(node.attributes)
				.children(Arr.map(node.children, (child) => render(h, child)))

/** The update's message as visitors read it. */
export const UpdateBody = <M>(h: Html.H<M>, body: string, className?: string) =>
	h.div
		.attrs({ class: cn(UPDATE_BODY_CLASS, className), "data-slot": "update-body" })
		.children(Arr.map(parseUpdateBody(renderUpdateBody(body)), (node) => render(h, node)))
