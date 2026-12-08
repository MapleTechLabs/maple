// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import {
	type SparkPoint,
	type SparkWindow,
	sparkSegments,
	type WindowSparklineOptions,
} from "../pages/infra-integrations/model/kit/window-sparkline"

// A thin line sparkline placed on the time window (Effect UI), as
// `page/infra-integrations/kit/window-sparkline`: a missing bucket breaks the line.

export type { SparkPoint, SparkWindow, WindowSparklineOptions }

const WIDTH = 100
const HEIGHT = 28

const pathOf = (runs: ReturnType<typeof sparkSegments>): string =>
	Arr.join(
		Arr.map(runs, (run) =>
			// A lone point draws as a dot through the round cap.
			run.length === 1
				? `M${run[0]?.[0] ?? 0} ${run[0]?.[1] ?? 0} h0.01`
				: Arr.join(
						Arr.map(run, ([px, py], index) => `${index === 0 ? "M" : "L"}${px} ${py}`),
						" ",
					),
		),
		" ",
	)

export const WindowSparkline = <M>(h: Html.H<M>, options: WindowSparklineOptions) =>
	h.svg
		.attrs({
			viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
			preserveAspectRatio: "none",
			fill: "none",
			class: cn("block h-7 w-full", options.className),
			"aria-hidden": options.label === undefined ? "true" : undefined,
			role: options.label === undefined ? undefined : "img",
			"aria-label": options.label,
		})
		.children(
			h.path.attrs({
				d: pathOf(sparkSegments(options.points, options.window, options.floor)),
				stroke: options.color,
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
				"vector-effect": "non-scaling-stroke",
			}),
		)
