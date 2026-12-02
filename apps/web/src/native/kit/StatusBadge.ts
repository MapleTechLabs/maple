// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import {
	STATUS_PRESETS,
	type StatusBadgeOptions,
	type StatusMeaning,
	type StatusPreset,
} from "../../page/kit/status-badge"

// `StatusBadge` (Effect UI), as `page/kit/status-badge`: a record's state as one word and colour.

export type { StatusBadgeOptions, StatusMeaning, StatusPreset } from "../../page/kit/status-badge"

const VARIANT = {
	positive: "ok",
	pending: "muted",
	attention: "warn",
	broken: "crit",
	inert: "outline",
} as const satisfies Record<StatusMeaning, string>

/** A state's badge: the preset's word on the variant its meaning picks. */
export const StatusBadge = <M>(h: Html.H<M>, status: StatusPreset, options: StatusBadgeOptions = {}) => {
	const preset = STATUS_PRESETS[status]
	return Badge(h, {
		variant: VARIANT[preset.meaning],
		size: options.size,
		className: options.className,
	}).children(options.label ?? preset.label)
}

/** A label outside the presets on the variant its meaning picks. */
export const MeaningBadge = <M>(
	h: Html.H<M>,
	meaning: StatusMeaning,
	label: string,
	options: Omit<StatusBadgeOptions, "label"> = {},
) => Badge(h, { variant: VARIANT[meaning], size: options.size, className: options.className }).children(label)
