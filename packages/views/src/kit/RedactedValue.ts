// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { redactionSegments } from "@maple/domain/attribute-redaction"
import { Array as Arr, String as Str } from "effect"
import { Badge } from "./Display"
import { Icon } from "./Icon"

// Values the sender or an ingest rule hid before Maple stored them (Effect UI): a muted lock chip
// where the value or part of it was, so a hidden value never reads as a real one.

const kindLabel = (kind: string) => Str.replaceAll("_", " ")(kind)

/** A whole value that was hidden; `kind` names what it was (`email`, `jwt`) when the marker said. */
export const RedactedChip = <M>(h: Html.H<M>, kind: string | null) =>
	Badge(h, {
		variant: "muted",
		size: "dense",
		weight: "normal",
		className: "h-4 sm:h-4 font-sans align-middle",
	})
		.attrs({
			"data-slot": "redacted-value",
			title:
				kind === null
					? "Hidden before Maple stored it"
					: `A ${kindLabel(kind)}, hidden before Maple stored it`,
		})
		.children(
			Icon(h, "LockIcon", { size: 10 }),
			kind === null
				? "Redacted"
				: ["Redacted", h.span.class("opacity-70").children(`· ${kindLabel(kind)}`)],
		)

/** An attribute that was removed: only its key arrived. */
export const RemovedChip = <M>(h: Html.H<M>) =>
	Badge(h, {
		variant: "muted",
		size: "dense",
		weight: "normal",
		className: "h-4 sm:h-4 font-sans align-middle",
	})
		.attrs({
			"data-slot": "redacted-value",
			title: "Removed before Maple stored it; only its key was kept",
		})
		.children(Icon(h, "LockIcon", { size: 10 }), "Removed before sending")

/** The value as text with a chip in each hidden part (a URL's path, a query value). */
export const RedactedText = <M>(h: Html.H<M>, value: string): ReadonlyArray<View.Content<M> | string> =>
	Arr.map(redactionSegments(value), (segment) =>
		segment._tag === "Text" ? segment.text : RedactedChip(h, segment.kind).class("mx-0.5"),
	)
