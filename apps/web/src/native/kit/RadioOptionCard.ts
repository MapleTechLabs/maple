// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChoiceCard, choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { Typography } from "@maple/views/kit/Typography"

// A radio choice card with a one-line title and a check drawn at its end state (Effect UI), as the
// PlanetScale picker's organization option and onboarding's `option-card`.

/** The radio's check, drawn at its end state (no stroke animation on first paint). */
const DrawnCheck = <M>(h: Html.H<M>, isChecked: boolean) =>
	h.span
		.attrs({
			"aria-hidden": "true",
			class: choiceCheckClass(isChecked, true, cn("mt-0.5", !isChecked && "opacity-0")),
		})
		.children(
			h.svg.attrs({ viewBox: "0 0 24 24", class: "size-3", fill: "none" }).children(
				h.path.attrs({
					d: "M5.252 12.7 10.2 18.63 18.748 5.37",
					stroke: "currentColor",
					"stroke-width": "3",
					"stroke-linecap": "round",
					"stroke-linejoin": "round",
					pathLength: "1",
					"stroke-dashoffset": "0px",
					"stroke-dasharray": isChecked ? "1px 1px" : "0px 1px",
					opacity: isChecked ? "1" : "0",
				}),
			),
		)

export type RadioOptionCardOptions<M> = Readonly<{
	/** The radio group's `name`. */
	name: string
	title: string
	isChecked: boolean
	onChange: M
}>

/** One radio option as a card: its title truncated on one line, the check at its end. */
export const RadioOptionCard = <M>(h: Html.H<M>, options: RadioOptionCardOptions<M>) =>
	ChoiceCard(
		h,
		{
			type: "radio",
			name: options.name,
			isChecked: options.isChecked,
			label: options.title,
			onChange: options.onChange,
			className: "items-start gap-3 p-4",
		},
		[
			h.div
				.class("min-w-0 flex-1 pt-px")
				.children(
					Typography(h, { size: "sm", weight: "medium", className: "block" }).children(
						Typography(h, { truncate: true }).children(options.title),
					),
				),
			DrawnCheck(h, options.isChecked),
		],
	)
