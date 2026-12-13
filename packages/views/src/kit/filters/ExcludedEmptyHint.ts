// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { Button } from "../Button"

// `ExcludedEmptyHint` (Effect UI), as `../../ui/filters/excluded-empty-hint`: why an empty list
// under an exclusion is empty, and the way out.

const MAX_NAMED_VALUES = 4

/** `null` when no value is excluded. */
export const ExcludedEmptyHint = <M>(
	h: Html.H<M>,
	options: Readonly<{ excluded: ReadonlyArray<string>; onClear: M; className?: string | undefined }>,
) => {
	const { excluded } = options
	if (excluded.length === 0) return null
	const named = Arr.join(excluded.slice(0, MAX_NAMED_VALUES), ", ")
	const rest = Num.subtract(excluded.length, MAX_NAMED_VALUES)
	const summary = rest > 0 ? `${named} +${rest} more` : named
	return h.div
		.class(
			cn(
				"mt-3 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-md border border-dashed border-destructive-a4 bg-destructive-a1 px-3 py-2 text-xs",
				options.className,
			),
		)
		.children(
			h.span
				.class("text-muted-foreground")
				.children(
					excluded.length === 1 ? "1 value is" : `${excluded.length} values are`,
					" being excluded:",
					" ",
					h.span.class("text-destructive").children(summary),
				),
			Button(h, { variant: "link", size: "xs" }, ["Remove exclusions"]).on("click", options.onClear),
		)
}
