// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Pieces both Vercel pages draw (Effect UI), as `page/infra-integrations/vercel/sections`'
 * `drainNotice` and `page/kit/threshold-scale`.
 */
import type { Html } from "@effect/ui/html"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { IntegrationLinkActions } from "../../../kit/InfraIntegrationParts"

export type DrainNoticeOptions = Readonly<{ lead: string; text: string; actionLabel: string }>

/** A drain the connection does not forward, or forwards alone: what it means, and the way to settings. */
export const DrainNotice = <M>(h: Html.H<M>, options: DrainNoticeOptions) =>
	HStack(h, {
		gap: "3",
		justify: "between",
		wrap: true,
		className: "rounded-md border bg-surface-faint px-4 py-2.5",
	}).children(
		Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
			Typography(h, { weight: "medium", tone: "foreground" }).children(`${options.lead} `),
			options.text,
		),
		IntegrationLinkActions(h, {
			integration: "vercel",
			actionLabel: options.actionLabel,
			actionVariant: "outline",
		}),
	)

// How far past the poor threshold the track runs, so a poor reading still has room to sit in.
const OVERSHOOT = 1.5

export type ThresholdScaleOptions = Readonly<{
	value: number
	good: number
	poor: number
	label: string
	className?: string | undefined
}>

/** A good / needs-work / poor track split at two thresholds, with a marker at the reading. */
export const ThresholdScale = <M>(h: Html.H<M>, options: ThresholdScaleOptions) => {
	const max = options.poor * OVERSHOOT
	const at = Math.min(100, Math.max(0, (options.value / max) * 100))
	return h.div
		.attrs({ class: cn("relative py-0.5", options.className), role: "img", "aria-label": options.label })
		.children(
			SegmentedBar(h, {
				className: "w-full gap-px bg-transparent",
				total: max,
				segments: [
					{ key: "good", value: options.good, className: TONE_FILL.ok },
					{ key: "needs", value: options.poor - options.good, className: TONE_FILL.warn },
					{ key: "poor", value: max - options.poor, className: TONE_FILL.crit },
				],
			}),
			h.div.attrs({
				"aria-hidden": "true",
				class: "absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-2xs bg-foreground",
				style: styleText({ left: `${at}%` }),
			}),
		)
}
