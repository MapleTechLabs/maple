// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The agent session pages' small marks (Effect UI): a model's label, the "+N" chip, a failure pill. */
import { HStack } from "@maple/views/kit/Stack"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { modelVendorColor, modelVendorIcon } from "@maple/views/lib/ai-vendor"
import { Badge } from "@maple/views/kit/Display"
import { ErrorCountPill } from "@maple/views/kit/ErrorCountPill"
import { Icon } from "@maple/views/kit/Icon"
import { Typography } from "@maple/views/kit/Typography"
import type { TriggerAttributes } from "@maple/views/kit/TooltipTrigger"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Array as Arr, Option } from "effect"
import { type DetectedModel, modelTitle } from "./model/kit/detected-models"

/** The "+N" after a first name: a chip with a hover state, naming the hidden rest on hover. */
export const MoreChip = <M>(
	h: Html.H<M>,
	options: Readonly<{ count: number; names?: ReadonlyArray<string> | undefined; className?: string }>,
) =>
	Badge(h, {
		variant: "muted",
		size: "dense",
		mono: true,
		weight: "normal",
		className: cn("cursor-default", options.className),
	})
		.attr(
			"title",
			options.names === undefined || options.names.length === 0
				? undefined
				: Arr.join(options.names, ", "),
		)
		.children(`+${options.count}`)

/** The vendor's mark and the model's name. */
export const ModelLabel = <M>(
	h: Html.H<M>,
	options: Readonly<{
		detected: DetectedModel
		moreCount?: number | undefined
		size?: number | undefined
		/** `null` leaves the title off, for a caller that names the model in a tooltip. */
		title?: string | null | undefined
		className?: string | undefined
	}>,
) => {
	const title = options.title === undefined ? modelTitle(options.detected) : options.title
	const color = modelVendorColor(options.detected)
	const moreCount = options.moreCount ?? 0
	return HStack(h, { as: "span", gap: "1.5", shrink: true, className: options.className })
		.attrs({ title: title ?? undefined })
		.children(
			Icon(h, modelVendorIcon(options.detected), {
				size: options.size ?? 13,
				className: "shrink-0",
				style: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(color), (color) => ({
						"--model-brand": color,
						color: "var(--model-brand)",
					})),
				),
			}).attr("aria-hidden", "true"),
			Typography(h, { truncate: true, className: "min-w-0" }).children(options.detected.displayName),
			moreCount > 0 && MoreChip(h, { count: moreCount }),
		)
}

/** A failure count as an aligned pill: turn failures red with the agent glyph, tool failures amber
 * with the gear. */
export const ErrorChip = <M>(
	h: Html.H<M>,
	options: Readonly<{
		iconName?: IconName | undefined
		count: number
		noun: string
		tone: "crit" | "warn"
		trigger?: TriggerAttributes | undefined
	}>,
) =>
	ErrorCountPill(
		h,
		options.iconName === undefined
			? { count: options.count, noun: options.noun, tone: options.tone, isAligned: true }
			: {
					iconName: options.iconName,
					count: options.count,
					noun: options.noun,
					tone: options.tone,
					isAligned: true,
				},
	).attrs(options.trigger ?? {})
