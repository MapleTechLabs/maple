// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { formatDuration, formatPercent } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import type { ServiceShare } from "../../traces/service-shares"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { tooltipTrigger } from "../TooltipTrigger"

// The trace anatomy's service spectrum (Effect UI), as `../../traces/service-shares`'s
// `serviceSpectrumBar`; the dashboard's and Maple Local's trace pages share it.

/** One segment per service, as wide as its share, each naming its service, time and share on hover. */
export const ServiceSpectrumBar = <M>(h: Html.H<M>, shares: ReadonlyArray<ServiceShare>) =>
	shares.length === 0
		? null
		: HStack(h, {
				align: "stretch",
				className: "h-1.5 w-full gap-px overflow-hidden rounded-full",
			}).children(
				Arr.map(shares, (share) =>
					h.span.attrs({
						class: "h-full",
						"data-base-ui-tooltip-trigger": "",
						"data-slot": "tooltip-trigger",
						...tooltipTrigger(
							`${share.serviceName} · ${formatDuration(share.durationMs)} · ${formatPercent(Num.divideUnsafe(share.percent, 100))}`,
						),
						style: styleText({
							width: `${share.percent}%`,
							"min-width": "4px",
							"background-color": getServiceColor(share.serviceName),
						}),
					}),
				),
			)
