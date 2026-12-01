// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Message, Model } from "../../charts/chart"

// One chart's interaction state (Effect UI): the Foldkit chart `Model`, `Message` and `update`
// as they are. The page that draws a chart keeps its `Model` (as it keeps a `Resizable`'s) and
// folds each `Message` the chart view sends through `onMessage` with `update`.

export { hiddenNamesIn, init, Message, Model, PlotGeometry, update } from "../../charts/chart"

/** What every chart view takes beside its inputs: its Model and how its messages reach the owner. */
export type ChartViewOptions<M> = Readonly<{
	model: Model
	onMessage: (message: Message) => M
}>
