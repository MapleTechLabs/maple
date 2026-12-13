// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Option, Order } from "effect"
import type { FindableSide, Found } from "../../lib/findable.helpers"
import { styleText } from "../style-text"

// Find in page for a virtualized list (Effect UI), as `../../lib/findable`'s `findableLayers`:
// rows outside the window get `hidden="until-found"` stand-ins before and after it. Each chunk of
// stand-ins is an `h.lazy`, so moving the window rebuilds only the chunks at its edges.

/** Stand-ins are grouped so the browser skips style and layout for a group until it matches. */
const CHUNK = 64

// Zero-size and invisible: the stand-in only has to be found, its row shows the text.
const LAYER_STYLE = styleText({
	position: "absolute",
	top: "0px",
	left: "0px",
	width: "100%",
	height: "0px",
	overflow: "clip",
	opacity: "0",
	"pointer-events": "none",
	contain: "strict",
})
const STAND_IN_STYLE = styleText({ position: "absolute", left: "0px", width: "100%" })

export interface FindableLayersInput<A> {
	readonly items: ReadonlyArray<A>
	/** The row's searchable text: what it shows, not timestamps. Module-level, so chunks stay lazy. */
	readonly textOf: (item: A, variant: string) => ReadonlyArray<string>
	/** Anything `textOf` reads besides the item (wrap mode, columns); a change rebuilds the chunks. */
	readonly variant: string
	/** The rendered rows' indices: their own text is what the browser finds. */
	readonly rendered: ReadonlyArray<number>
	readonly found: Option.Option<Found>
}

const StandIn = <M, A>(
	h: Html.H<M>,
	index: number,
	isFound: boolean,
	item: A,
	textOf: (item: A, variant: string) => ReadonlyArray<string>,
	variant: string,
) =>
	h.div
		.key(String(index))
		.attrs({
			"data-findable-index": String(index),
			style: STAND_IN_STYLE,
			hidden: isFound ? undefined : "until-found",
		})
		// One text node per row: a stand-in costs two DOM nodes.
		.children(Arr.join(textOf(item, variant), " "))

const Group = <M, A>(
	h: Html.H<M>,
	key: string,
	chunk: number,
	from: number,
	to: number,
	found: number,
	items: ReadonlyArray<A>,
	textOf: (item: A, variant: string) => ReadonlyArray<string>,
	variant: string,
) =>
	h.div
		.key(key)
		.attr("hidden", found >= 0 ? undefined : "until-found")
		.children(
			Arr.flatMap(
				Arr.range(
					Num.multiply(chunk, CHUNK),
					Num.decrement(Num.sum(Num.multiply(chunk, CHUNK), CHUNK)),
				),
				(index) => {
					const item = items[index]
					if (item === undefined || ((index < from || index > to) && index !== found)) return []
					return [StandIn(h, index, index === found, item, textOf, variant)]
				},
			),
		)

const Layer = <M, A>(
	h: Html.H<M>,
	side: FindableSide,
	from: number,
	to: number,
	input: FindableLayersInput<A>,
) => {
	const found = Option.match(input.found, {
		onNone: () => -1,
		onSome: (match) => (match.side === side ? match.index : -1),
	})
	const rangeChunks =
		from <= to ? Arr.range(floor(Num.divideUnsafe(from, CHUNK)), floor(Num.divideUnsafe(to, CHUNK))) : []
	const chunks = Arr.sort(
		Arr.dedupe(found < 0 ? rangeChunks : [...rangeChunks, floor(Num.divideUnsafe(found, CHUNK))]),
		Order.Number,
	)
	return h.div
		.key(side)
		.attrs({ "data-findable-side": side, style: LAYER_STYLE })
		.children(
			Arr.map(chunks, (chunk) => {
				const first = Num.multiply(chunk, CHUNK)
				const last = Num.decrement(Num.sum(first, CHUNK))
				// Only the part of the range inside this chunk is a lazy argument, so moving the window
				// rebuilds the one or two chunks at its edges.
				return h.lazy(
					Group<M, A>,
					`${side}-${chunk}`,
					chunk,
					Num.ReducerMax.combine(from, first),
					Num.ReducerMin.combine(to, last),
					found >= first && found <= last ? found : -1,
					input.items,
					input.textOf,
					input.variant,
				)
			}),
		)
}

/**
 * The two stand-in layers, placed in the list container (positioned, as tall as the list): the
 * `before` layer ahead of the rendered rows, the `after` layer behind them.
 */
export const FindableLayers = <M, A>(h: Html.H<M>, input: FindableLayersInput<A>) => {
	const first = Arr.match(input.rendered, {
		onEmpty: () => input.items.length,
		onNonEmpty: (rendered) => Num.ReducerMin.combineAll(rendered),
	})
	const last = Arr.match(input.rendered, {
		onEmpty: () => Num.decrement(input.items.length),
		onNonEmpty: (rendered) => Num.ReducerMax.combineAll(rendered),
	})
	return {
		before: Layer(h, "before", 0, Num.decrement(first), input),
		after: Layer(h, "after", Num.increment(last), Num.decrement(input.items.length), input),
	} as const
}
