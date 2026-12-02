// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { ICON_CLASS_MARK, ICON_ID_MARK, ICON_SIZE_MARK, type IconNode } from "../ui/icon-node"
import { styleText } from "./style-text"
import { ICON_DEFAULT_SIZES, ICON_TREES, type IconName } from "../ui/icons.generated"

// `Icon` (Effect UI): a generated Nucleo icon as an `<svg>`, drawn as `../ui/icon` draws it.

export type { IconName } from "../ui/icons.generated"

export type IconOptions = Readonly<{
	/** Width and height. Defaults to the icon's own (24 for most). */
	size?: number | string | undefined
	className?: string | undefined
	/** Inline style (`{ color }`). */
	style?: Readonly<Record<string, string>> | undefined
	/** Root attributes the call site sets to `undefined` (`aria-hidden={undefined}`). */
	removedAttributes?: ReadonlyArray<string> | undefined
	/** The icon's own `useId` (a gradient id), unique on the page; defaults to the icon's name. */
	id?: string | undefined
}>

/** The element's own attributes: the size and id marks filled in, the class mark dropped. */
const attributesOf = (
	attributes: IconNode[1],
	options: IconOptions,
	size: string,
	id: string,
): Record<string, string> =>
	Rec.fromEntries(
		Arr.flatMap(attributes, ([name, value]): ReadonlyArray<readonly [string, string]> => {
			if (options.removedAttributes?.includes(name) === true) return []
			if (value === ICON_CLASS_MARK) return []
			return [[name, value === ICON_SIZE_MARK ? size : Str.replaceAll(ICON_ID_MARK, id)(value)]]
		}),
	)

const hasClassMark = (attributes: IconNode[1]) =>
	Arr.some(attributes, ([, value]) => value === ICON_CLASS_MARK)

/** One element of the tree with its children, drawn with only the tree's own attributes below the root. */
const renderNode = <M>(
	h: Html.H<M>,
	[tag, attributes, children]: IconNode,
	options: IconOptions,
	size: string,
	id: string,
) => {
	const builder = (tag === "svg" ? h.svg : h[tag]).attrs(attributesOf(attributes, options, size, id))
	const classed =
		hasClassMark(attributes) && options.className !== undefined && options.className !== ""
			? builder.class(options.className)
			: builder
	const styled =
		tag === "svg" && options.style !== undefined
			? classed.attr("style", styleText(options.style))
			: classed
	return styled.children(Arr.map(children, (child): View.Content<M> => renderNode(h, child, {}, size, id)))
}

/** One icon tree without the registry lookup, so a bundle keeps only it; 24 unless `size` says. */
export const IconTree = <M>(h: Html.H<M>, tree: IconNode, name: IconName, options: IconOptions = {}) =>
	renderNode(h, tree, options, String(options.size ?? 24), options.id ?? name)

/** A generated icon by name. The `<svg>` builder comes back, so the caller can add attributes. */
export const Icon = <M>(h: Html.H<M>, name: IconName, options: IconOptions = {}) =>
	IconTree(h, ICON_TREES[name], name, { ...options, size: options.size ?? ICON_DEFAULT_SIZES[name] ?? 24 })

/** A row's leading icon (Effect UI), as `../ui/icon`'s `rowIcon`: 16px, muted, aligned to the first line. */
export const RowIcon = <M>(h: Html.H<M>, name: IconName) =>
	Icon(h, name, { size: 16, className: "mt-0.5 shrink-0 text-muted-foreground" })
