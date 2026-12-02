// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/quick-start`'s screen for its step: the frame (`Shell`) and the step drawn in it. Each step's data
 * arrives as plain inputs, so parity probes and labs draw any state without the page's reads.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { QuickStartState } from "../../../../page/onboarding/quick-start-state"
import type { QuickStartMessage, RegionChoice } from "./messages"
import { RegionStep } from "./RegionStep"
import { MotionStep, type ScreenStep, Shell } from "./Shell"
import { StackPreview, StackStep } from "./StackStep"

type H = Html.H<QuickStartMessage>
type Content<R = never> = View.Input<QuickStartMessage, R>

export type ScreenInputs<R = never> = Readonly<{
	state: QuickStartState
	step: ScreenStep
	region: RegionChoice
	languageQuery: string
	orgName: string
	hasPlan: boolean
	/** The root's account cluster beside the trail. */
	account: Content
	/** Steps drawn by their own components (plan cards, team, the connect drawer). */
	planStep: Content<R>
}>

export const QuickStartScreen = <R>(h: H, inputs: ScreenInputs<R>) => {
	const shell = (aside: Content | null, ...children: ReadonlyArray<Content<R>>) =>
		Shell(
			h,
			{
				state: inputs.state,
				trail: { orgName: inputs.orgName, hasPlan: inputs.hasPlan },
				step: inputs.step,
				account: inputs.account,
				aside,
			},
			...children,
		)
	switch (inputs.step) {
		case "region":
			return shell(null, MotionStep(h, "region", RegionStep(h, inputs.region)))
		case "plan":
			return shell(null, MotionStep(h, "plan", inputs.planStep))
		case "stack":
			return shell(
				StackPreview(h, inputs.orgName, inputs.state),
				MotionStep(h, "stack", StackStep(h, inputs.state, inputs.languageQuery, inputs.hasPlan)),
			)
		default:
			return shell(null)
	}
}
