import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	listFooterCenterStyles,
	listFooterStartStyles,
	listFooterStyles,
	loadingMoreRowSpinnerStyles,
	loadingMoreRowStyles,
} from "./list-footer.styles"
import { spinnerStyles } from "./spinner.styles"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { Option, String as Str } from "effect"
// A list's footer (Effect UI), as `../ui/list-footer`: the count, a load-more button and the
// loading-more row. The count is formatted en-US, the app's locale.

const count = (value: number) => value.toLocaleString("en-US")

/** The count line, or `null` without a count or noun. */
const countText = (
	options: Readonly<{
		shown?: number | undefined
		total?: number | undefined
		noun?: string | undefined
		singular?: string | undefined
		isCapped?: boolean | undefined
		hasMore?: boolean | undefined
	}>,
): string | null => {
	const { shown, total, noun } = options
	if (shown === undefined || noun === undefined || noun === "") return null
	const one =
		options.singular ??
		(/[^s]s$/.test(noun) && !Str.endsWith("ies")(noun) ? Str.slice(0, -1)(noun) : noun)
	const nounFor = (n: number) => (n === 1 ? one : noun)
	// An unbounded total (Infinity) says "more", never "∞".
	if (total !== undefined && total > shown && !Number.isFinite(total))
		return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	if (total !== undefined && total > shown)
		return `Showing ${count(shown)} of ${count(total)} ${nounFor(total)}`
	if (options.isCapped === true)
		return `Showing first ${count(shown)} ${nounFor(shown)}, narrow the filters to see more`
	if (options.hasMore === true) return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	return `${count(shown)} ${nounFor(shown)}`
}

export type ListFooterOptions<M> = Readonly<{
	shown?: number | undefined
	total?: number | undefined
	noun?: string | undefined
	singular?: string | undefined
	hasMore?: boolean | undefined
	isLoading?: boolean | undefined
	isFailed?: boolean | undefined
	isCapped?: boolean | undefined
	onLoadMore?: M | undefined
	align?: "start" | "center" | undefined
	className?: string | undefined
	/** After the count and the button, in the same row. */
	children?: ReadonlyArray<View.Content<M>> | undefined
}>

/** The footer under a paged list; `null` when it has nothing to say. */
export const ListFooter = <M>(h: Html.H<M>, options: ListFooterOptions<M>) => {
	const children = options.children ?? []
	const text = countText(definedOf(options))
	const canLoad =
		options.onLoadMore !== undefined && (options.hasMore === true || options.isFailed === true)
	if (text === null && !canLoad && children.length === 0) return null
	return h.div
		.attrs({
			class: cn(
				listFooterStyles,
				(options.align ?? "center") === "center" ? listFooterCenterStyles : listFooterStartStyles,
				options.className,
			),
			"data-slot": "list-footer",
		})
		.children(
			text !== null && h.span.children(text),
			canLoad &&
				options.onLoadMore !== undefined &&
				Button(h, { variant: "outline", size: "sm", isLoading: options.isLoading ?? false }, [
					options.isFailed === true ? "Try again" : "Load more",
				]).on("click", options.onLoadMore),
			children,
		)
}

/** The in-table "Loading more…" row of an infinite list. */
export const LoadingMoreRow = <M>(h: Html.H<M>, label = "Loading more…") =>
	h.div.attrs({ class: loadingMoreRowStyles, role: "status" }).children(
		Icon(h, "LoaderIcon", { className: cn(spinnerStyles, loadingMoreRowSpinnerStyles) }).attrs({
			"aria-hidden": "true",
			"aria-label": "Loading",
			role: "status",
		}),
		label,
	)

/** The count's fields that are set: the Foldkit options type has no explicit `undefined`. */
const definedOf = (options: ListFooterOptions<unknown>) => ({
	...Option.match(Option.fromUndefinedOr(options.shown), {
		onNone: () => undefined,
		onSome: (shown) => ({ shown }),
	}),
	...Option.match(Option.fromUndefinedOr(options.total), {
		onNone: () => undefined,
		onSome: (total) => ({ total }),
	}),
	...Option.match(Option.fromUndefinedOr(options.noun), {
		onNone: () => undefined,
		onSome: (noun) => ({ noun }),
	}),
	...Option.match(Option.fromUndefinedOr(options.singular), {
		onNone: () => undefined,
		onSome: (singular) => ({ singular }),
	}),
	...Option.match(Option.fromUndefinedOr(options.isCapped), {
		onNone: () => undefined,
		onSome: (isCapped) => ({ isCapped }),
	}),
	...Option.match(Option.fromUndefinedOr(options.hasMore), {
		onNone: () => undefined,
		onSome: (hasMore) => ({ hasMore }),
	}),
})
