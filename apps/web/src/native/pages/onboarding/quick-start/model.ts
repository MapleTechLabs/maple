// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/quick-start`'s props and Model, and the progress rules its update follows. */
import { Schema } from "effect"
import {
	isQuickStartFinished,
	QuickStartState,
	reopenedForPlan,
	resolveQuickStartStep,
	storageKeyOf,
} from "../../../../page/onboarding/quick-start-state"
import { Option } from "effect"
import { Offer } from "../pricing/messages"
import { RegionChoice, SaveEntry } from "./messages"
import type { ScreenStep } from "./Shell"

export const QuickStartProps = Schema.Struct({
	/** The active org: its saved progress, its connect reads. */
	orgId: Schema.String,
	/** The org has no region yet: the region step holds back the others. */
	needsRegion: Schema.Boolean,
	/** The org holds a plan (`hasPlanOf`), so the plan step is done and skipped; `null` while the customer read is out. */
	hasPlan: Schema.NullOr(Schema.Boolean),
	/** The customer carries a live subscription (`hasSelectedPlan`): ends a wait on the Stripe return. */
	isPlanActive: Schema.Boolean,
	/** A new org gets the no-card trial; one whose plan lapsed, a subscription. */
	offer: Offer,
	/** Opened with `?checkout=complete`. */
	isCheckoutReturn: Schema.Boolean,
	/** The org's name, or "Your team" without one. */
	orgName: Schema.String,
	timeZone: Schema.String,
	/** Where the last step sends them (`redirect_url`, else home). */
	redirectUrl: Schema.optional(Schema.String),
})
export type QuickStartProps = typeof QuickStartProps.Type

export const QuickStartModel = Schema.Struct({
	/** `null` until the saved progress is read. */
	state: Schema.NullOr(QuickStartState),
	saveEntry: SaveEntry,
	region: RegionChoice,
	/** The stack step's language search; not saved, it starts empty each visit. */
	languageQuery: Schema.String,
	/** Back from Stripe, and the plan has not been seen yet: the plan step's cards wait on the sync. */
	isCheckoutReturn: Schema.Boolean,
})
export type QuickStartModel = typeof QuickStartModel.Type

export const storageKeyFor = (orgId: string): string =>
	storageKeyOf(orgId === "" ? Option.none() : Option.some(orgId))

/** The step on screen: the region gate first, then the saved step against the plan. */
export const screenStepOf = (state: QuickStartState, needsRegion: boolean, hasPlan: boolean): ScreenStep =>
	needsRegion ? "region" : resolveQuickStartStep(state, hasPlan)

/** What a loaded save turns into: a finished one leaves (`isLeaving`), or without a plan goes back to the plan step. */
export const arrivedState = (
	state: QuickStartState,
	hasPlan: boolean,
): Readonly<{ state: QuickStartState; isLeaving: boolean }> =>
	!isQuickStartFinished(state)
		? { state, isLeaving: false }
		: hasPlan
			? { state, isLeaving: true }
			: { state: reopenedForPlan(state), isLeaving: false }
