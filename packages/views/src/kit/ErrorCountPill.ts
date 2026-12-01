// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ErrorCountPillOptions as FoldkitErrorCountPillOptions } from "../ui/error-count-pill"
import { Badge } from "./Display"
import { Icon } from "./Icon"
import { StatusDot } from "./StatusDot"

// `ErrorCountPill` (Effect UI): a failure count as a toned pill, led by a dot or its kind's glyph,
// as `../ui/error-count-pill` draws it.

export type ErrorCountPillOptions = Omit<FoldkitErrorCountPillOptions<never>, "attributes">

const EDGE = { crit: "border-severity-error-a3", warn: "border-severity-warn-a3" } as const

const AlignedLabel = <M>(h: Html.H<M>, count: number, noun: string) =>
	h.span.children(
		h.span.class("inline-block min-w-[2ch] text-right").children(String(count)),
		" ",
		h.span.class("inline-block min-w-[5ch]").children(count === 1 ? noun : `${noun}s`),
	)

export const ErrorCountPill = <M>(h: Html.H<M>, options: ErrorCountPillOptions) => {
	const tone = options.tone ?? "crit"
	const noun = options.noun === undefined ? "error" : options.noun
	return Badge(h, {
		pill: true,
		size: options.size ?? "xs",
		mono: true,
		variant: tone,
		className: cn("gap-1.5", EDGE[tone], options.className),
	}).children(
		options.iconName === undefined
			? StatusDot(h, { tone, size: "sm" })
			: Icon(h, options.iconName, {
					size: options.size === "default" ? 12 : 10,
					className: "shrink-0",
				}).attrs({ "aria-hidden": "true" }),
		noun === null
			? String(options.count)
			: options.isAligned === true
				? AlignedLabel(h, options.count, noun)
				: countLabel(options.count, noun),
	)
}
