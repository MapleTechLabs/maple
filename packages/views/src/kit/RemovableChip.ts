// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { typographyClass } from "../ui/typography.helpers"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { HStack } from "./Stack"
import { Typography } from "./Typography"

// `RemovableChip` (Effect UI): an active filter as a small mono chip, its label then an x that
// removes it, drawn as `../ui/removable-chip` draws it.

const CHIP_CLASS = typographyClass({
	size: "3xs",
	tone: "muted",
	mono: true,
	className: "rounded-sm border border-border-subtle bg-surface-well py-0.5 pr-0.5 pl-1.5",
})

export type RemovableChipOptions<M> = Readonly<{
	label: string
	onRemove: M
	/** A small mark before the label (a provider's logo). */
	leading?: View.Content<M> | undefined
}>

/** The chip's `span`; the x sends `onRemove`. */
export const RemovableChip = <M>(h: Html.H<M>, options: RemovableChipOptions<M>) =>
	HStack(h, { gap: "1", inline: true, as: "span", className: CHIP_CLASS }).children(
		options.leading ?? [],
		Typography(h, { tone: "soft", truncate: true, className: "max-w-[22ch]" }).children(options.label),
		Button(
			h,
			{
				variant: "ghost",
				size: "icon-2xs",
				className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
			},
			[Icon(h, "XmarkIcon")],
		)
			.attrs({ "aria-label": `Remove ${options.label}` })
			.on("click", options.onRemove),
	)
