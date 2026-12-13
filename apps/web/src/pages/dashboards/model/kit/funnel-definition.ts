// The funnel definition vocabulary shared by the dashboard funnel widget and
// the step builder it mounts.
//
// A definition is `steps` + `keyBy` + `windowSeconds` (+ optional
// `breakdownBy`), exactly the option bag `productEventsFunnelQuery` takes; the
// wire schemas live in `@maple/query-model` and are reused here unchanged so a
// widget's stored config and an API request decode the same shape.
import {
	FunnelSessionDimension,
	type FunnelKeyBy as FunnelKeyByType,
	type FunnelSessionDimension as FunnelSessionDimensionType,
	type FunnelStep as FunnelStepType,
} from "@maple/query-model"
import { Number as Num, Array as Arr, String as Str } from "effect"

export const DEFAULT_FUNNEL_KEY_BY: FunnelKeyByType = "person"

export const DEFAULT_FUNNEL_WINDOW_SECONDS = Num.multiply(24, 3600)

export const FUNNEL_WINDOW_OPTIONS: ReadonlyArray<{ readonly value: number; readonly label: string }> = [
	{ value: 3600, label: "1 hour" },
	{ value: Num.multiply(24, 3600), label: "24 hours" },
	{ value: Num.multiply(Num.multiply(7, 24), 3600), label: "7 days" },
	{ value: Num.multiply(Num.multiply(30, 24), 3600), label: "30 days" },
]

export const FUNNEL_KEY_BY_OPTIONS: ReadonlyArray<{
	readonly value: FunnelKeyByType
	readonly label: string
	readonly description: string
}> = [
	{
		value: "person",
		label: "Person",
		description:
			"User id when known, else the visitor. Anonymous and signed-in activity collapse into one.",
	},
	{ value: "visitor", label: "Visitor", description: "The browser's anonymous visitor id." },
	{ value: "user", label: "User", description: "Identified users only." },
	{
		value: "group",
		label: "Group",
		description: "The account or team your app identifies users into. Events without one take no part.",
	},
	{
		value: "session",
		label: "Session",
		description: "Each session on its own; server events take no part.",
	},
]

export const FUNNEL_SESSION_DIMENSIONS: ReadonlyArray<FunnelSessionDimensionType> =
	FunnelSessionDimension.literals

/** Steps with something to match on. A blank event name is a step still being typed. */
export const completedSteps = (steps: ReadonlyArray<FunnelStepType>): ReadonlyArray<FunnelStepType> =>
	Arr.filter(steps, (step) => {
		switch (step.kind) {
			case "event":
				return Str.trim(step.eventName) !== ""
			case "page":
				return Str.trim(step.pagePath) !== ""
			case "session":
				return Str.trim(step.value) !== ""
		}
	})
