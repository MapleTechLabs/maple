import { getServiceColor } from "@maple/ui/lib/colors"
import { formatDuration, formatPercent } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { hstack } from "../../ui/stack"
import { tooltipTrigger } from "../../ui/tooltip-host"
import { ServiceShare } from "../service-shares"

// The Foldkit trace submodels, for the timeline and worst-case labs that still run them; native code uses `kit/traces`. Goes with them.

/** One segment per service, as wide as its share, each naming its service, time and share on hover. */
export const serviceSpectrumBar = <M>(h: HtmlBuilder<M>, shares: ReadonlyArray<ServiceShare>): Html | null =>
	shares.length === 0
		? null
		: hstack(
				h,
				{ align: "stretch", className: "h-1.5 w-full gap-px overflow-hidden rounded-full" },
				Arr.map(shares, (share) =>
					h.span(
						[
							h.Class("h-full"),
							h.DataAttribute("base-ui-tooltip-trigger", ""),
							h.DataAttribute("slot", "tooltip-trigger"),
							...tooltipTrigger(
								h,
								`${share.serviceName} · ${formatDuration(share.durationMs)} · ${formatPercent(share.percent / 100)}`,
							),
							h.Style({
								width: `${share.percent}%`,
								"min-width": "4px",
								"background-color": getServiceColor(share.serviceName),
							}),
						],
						[],
					),
				),
			)
