import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Array as Arr, Result } from "effect"
import { typographyClass, type TypographyBaseOptions } from "./typography.helpers"

// `Typography` (Effect UI): a run of text on the type scale, the classes of `../ui/typography`.
// It returns the element's builder: the caller adds attributes, handlers and children.

export type {
	TypographyHoverTone,
	TypographySize,
	TypographyTone,
	TypographyWeight,
} from "./typography.helpers"

export type TypographyOptions = TypographyBaseOptions

const element = <M>(h: Html.H<M>, as: NonNullable<TypographyOptions["as"]>) => {
	switch (as) {
		case "span":
			return h.span
		case "p":
			return h.p
		case "div":
			return h.div
	}
}

type Titled<M> = Readonly<{
	elementAttrs: Readonly<Record<string, string>>
	content: ReadonlyArray<View.Node<M, unknown>> | undefined
}>

/**
 * A `forward` step that titles an element by its text, so what an ellipsis cuts can still be read.
 * A caller's own `title` (`""` for none), a tooltip trigger and markup children are left alone.
 */
export const titledByText = <M, B extends Titled<M> & { attr(name: string, value: string): B }>(
	node: B & Titled<M>,
): B => {
	const { title, "data-base-ui-tooltip-trigger": tooltip } = node.elementAttrs
	const content = node.content ?? []
	const texts = Arr.filterMap(content, (child) =>
		child._tag === "Text" ? Result.succeed(child.text) : Result.failVoid,
	)
	return title !== undefined || tooltip !== undefined || texts.length === 0 || texts.length < content.length
		? node
		: node.attr("title", Arr.join(texts, ""))
}

/** A `span` (or `p`, `div`) carrying the size, tone and weight tokens. */
export const Typography = <M>(h: Html.H<M>, options: TypographyOptions) => {
	const text = element(h, options.as ?? "span").class(typographyClass(options))
	return options.truncate === true ? text.forward(titledByText) : text
}
