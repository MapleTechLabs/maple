// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/`: the engineers' Overview, or the analyst's once the viewer is known to be one. */
import { type Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { reportBreadcrumbs } from "../../chrome"
import { AnalystOverview } from "./AnalystOverview"
import { OperatorOverview, OverviewProps } from "./OperatorOverview"

const RootMessage = UiSchema.TaggedEnum({ Noop: {} })

/** The audience's page with the services `R` it still needs: the app's, or none on fixtures. */
type Needing<C, R> =
	C extends Component.Component<
		infer N,
		infer P,
		infer Mo,
		infer Ms,
		infer E,
		infer _R,
		infer V,
		infer L,
		infer Sl
	>
		? Component.Component<N, P, Mo, Ms, E, R, V, L, Sl>
		: never

/**
 * The page over the two audiences' components; the lab passes them on fixtures. The role can
 * arrive after the page mounted, so the choice is read from the props on every render.
 */
export const makeOverviewPage = <R>(
	pages: Readonly<{
		operator: Needing<typeof OperatorOverview, R>
		analyst: Needing<typeof AnalystOverview, R>
	}>,
) =>
	Html.component({
		name: "OverviewRoot",
		props: OverviewProps,
		model: Schema.Struct({}),
		message: RootMessage,
	}).make({
		init: () => ({}),
		update: { Noop: ($) => $.model },
		// An analyst's `<h1>` is the status line, so the crumb is what names the page.
		subscriptions: ($) => [
			reportBreadcrumbs([{ label: "Overview", isPageHeading: $.props.context.audience !== "analyst" }]),
		],
		view: (h) =>
			h.props.context.audience === "analyst"
				? pages.analyst(h, { props: h.props })
				: pages.operator(h, { props: h.props }),
	})

export const OverviewPage = makeOverviewPage({ operator: OperatorOverview, analyst: AnalystOverview })
