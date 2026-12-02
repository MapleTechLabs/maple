// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"

// The tool scope row (Effect UI), as `page/kit/tools/scope-row`: what the page is about, one click
// out of each.

export type ScopeChip = Readonly<{ kind: "tool" | "model"; value: string }>

export type ScopeRowOptions<M> = Readonly<{
	chips: ReadonlyArray<ScopeChip>
	/** "120 of 4.0K calls match · 8 sessions" (`scopeSummary`). */
	summary: string
	onRemove: (chip: ScopeChip) => M
	onClearAll: M
}>

const ChipButton = <M>(h: Html.H<M>, chip: ScopeChip, onRemove: M) =>
	Pressable(h, {
		label: `Remove ${chip.kind} ${chip.value}`,
		className:
			"inline-flex h-[22px] max-w-64 items-center gap-1.5 rounded-sm border border-primary-a4 bg-primary-a2 px-2 hover:bg-primary-a3 active:bg-primary-a3",
	})
		.key(`${chip.kind}:${chip.value}`)
		.attrs({ "data-base-ui-tooltip-trigger": "", "data-slot": "tooltip-trigger" })
		.on("click", onRemove)
		.children(
			Typography(h, { size: "2xs", tone: "muted" }).children(chip.kind),
			Typography(h, { size: "2xs", tone: "primary", truncate: true }).children(chip.value),
			Icon(h, "XmarkIcon", { size: 10, className: "shrink-0 text-muted-foreground" }).attr(
				"aria-hidden",
				"true",
			),
		)

export const ScopeRow = <M>(h: Html.H<M>, options: ScopeRowOptions<M>) => {
	// The leading number is the answer; the rest of the sentence is its unit.
	const [count, ...rest] = Str.split(" ")(options.summary)
	return HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-4 gap-y-2 border-b border-border bg-card px-6 py-2.5 font-mono",
	}).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Eyebrow(h, { variant: "mono" }, ["Scope"]),
			...(options.chips.length === 0
				? [Typography(h, { size: "2xs", tone: "subtle" }).children("all tools · all models")]
				: [
						...Arr.map(options.chips, (chip) => ChipButton(h, chip, options.onRemove(chip))),
						Button(
							h,
							{
								variant: "link",
								size: "xs",
								className: "h-auto px-0.5 text-2xs text-muted-foreground sm:text-2xs",
							},
							["Clear all"],
						).on("click", options.onClearAll),
					]),
		),
		HStack(h, {
			gap: "1.5",
			align: "center",
			as: "span",
			className: typographyClass({ size: "2xs", numeric: true }),
		}).children(
			Typography(h, { tone: "foreground" }).children(count ?? ""),
			Typography(h, { tone: "muted" }).children(Arr.join(rest, " ")),
		),
	)
}
