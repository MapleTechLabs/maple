/**
 * `/quick-start`'s screen for its step: the frame (`Shell`) and the step drawn in it. Each step's data
 * arrives as plain inputs, so parity probes and labs draw any state without the page's reads.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { StackPlatform } from "../model/onboarding-stack"
import type { LiveData } from "../model/quick-start-live"
import type { QuickStartState } from "../model/quick-start-state"
import { type ConnectKeys, ConnectPreview, ConnectStep, type Migrating } from "./ConnectStep"
import { LiveStep } from "./LiveStep"
import type { QuickStartMessage, RegionChoice } from "./messages"
import { type ConnectData, type SetupEmail, hasConnectArrived, hasOwnData, isConnectPending } from "./model"
import { RegionStep } from "./RegionStep"
import { MotionStep, type ScreenStep, Shell } from "./Shell"
import { StackPreview, StackStep } from "./StackStep"

type H = Html.H<QuickStartMessage>
type Content<R = never> = View.Input<QuickStartMessage, R>

export type ScreenInputs<R = never, RA = never, RD = never> = Readonly<{
	state: QuickStartState
	step: ScreenStep
	region: RegionChoice
	languageQuery: string
	connect: ConnectData
	setupEmail: SetupEmail | null
	keys: ConnectKeys
	live: LiveData
	/** The running no-card trial's end: the live step offers the card once data arrives. */
	trialEndsAt: number | null
	isAddingCard: boolean
	orgName: string
	/** The plan cards are part of this visit: the trail names them and the stack step goes back to them. */
	showsPlan: boolean
	hasSmartAlerts: boolean
	invited: number
	/** `null` outside the `migrations` rollout. */
	migrating: Migrating | null
	resumable: ReadonlyArray<StackPlatform>
	setupLink: string
	/** The root's account cluster beside the trail. */
	account: Content
	/** Parts drawn by their own components: the plan cards, the agent hand-off, the team step and preview. */
	planStep: Content<R>
	agentPrompt: View.Content<QuickStartMessage, RA>
	teamStep: Content<R>
	teamPreview: Content
	/** The connect drawer, over any step (an OAuth return lands on the current one). */
	drawer: Content<RD>
}>

export const QuickStartScreen = <R, RA, RD>(h: H, inputs: ScreenInputs<R, RA, RD>) => {
	const shell = (aside: Content | null, step: Content<R | RA>) =>
		Shell<R | RA | RD>(
			h,
			{
				state: inputs.state,
				trail: { showsPlan: inputs.showsPlan },
				step: inputs.step,
				account: inputs.account,
				aside,
			},
			MotionStep(h, inputs.step, step),
			inputs.drawer,
		)
	switch (inputs.step) {
		case "region":
			return shell(null, RegionStep(h, inputs.region))
		case "plan":
			return shell(null, inputs.planStep)
		case "stack":
			return shell(
				StackPreview(h, inputs.orgName, inputs.state),
				StackStep(h, inputs.state, inputs.languageQuery, inputs.showsPlan),
			)
		case "connect":
			return shell(
				ConnectPreview(
					h,
					inputs.orgName,
					inputs.connect,
					inputs.state,
					inputs.migrating?.isOn === true,
				),
				ConnectStep(h, {
					state: inputs.state,
					connect: inputs.connect,
					setupEmail: inputs.setupEmail,
					keys: inputs.keys,
					agentPrompt: inputs.agentPrompt,
					migrating: inputs.migrating,
					resumable: inputs.resumable,
					setupLink: inputs.setupLink,
					hasArrived: hasConnectArrived(inputs.connect, inputs.live, inputs.state.stack.platforms),
					hasData: hasOwnData(inputs.connect, inputs.live),
					isPending: isConnectPending(inputs.connect, inputs.live),
				}),
			)
		case "live":
			return shell(
				null,
				LiveStep(h, {
					state: inputs.state,
					connect: inputs.connect,
					live: inputs.live,
					orgName: inputs.orgName,
					invited: inputs.invited,
					hasSmartAlerts: inputs.hasSmartAlerts,
					trialEndsAt: inputs.trialEndsAt,
					isAddingCard: inputs.isAddingCard,
				}),
			)
		case "team":
			return shell(inputs.teamPreview, inputs.teamStep)
	}
}
