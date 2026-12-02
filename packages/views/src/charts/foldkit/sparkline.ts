import { cn } from "@maple/ui/lib/utils"
import { Mount, Submodel } from "foldkit"
import { Message, type Model } from "../chart"
import { SPARKLINE_ATTRIBUTE, SparklineInputs, sparklineData, sparklineStream } from "../sparkline"

// The Foldkit view, for the Foldkit labs and `page/*` modules that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

/** Draws the element's `data-sparkline` and follows it (a MutationObserver picks up new data). */
export const MountSparkline = /* @__PURE__ */ Mount.defineStream("MountSparkline", {
	messages: [Message.cases.CompletedMountChart, Message.cases.ChangedChartFocus],
	execute: ({ element }) => sparklineStream(element),
})

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, SparklineInputs>(
	(_model, inputs, h) =>
		inputs.values.length === 0 && inputs.isFramedWhenEmpty !== true
			? h.div([h.Class(inputs.className ?? "")], [])
			: h.div(
					[
						h.Class(cn("relative select-none", inputs.className)),
						h.Attribute("role", "img"),
						h.AriaLabel("Trend"),
						h.Attribute(SPARKLINE_ATTRIBUTE, sparklineData(inputs)),
						h.OnMount(MountSparkline()),
					],
					[],
				),
)
