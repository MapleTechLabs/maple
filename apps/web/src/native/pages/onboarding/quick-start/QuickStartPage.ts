// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/quick-start`: the region gate, then plan, stack, connect, live and team, one step at a time,
 * resumed from localStorage, then the app. Not an island: the Foldkit root draws
 * `page/onboarding/quick-start` outside the shell; the root swap mounts this component (see
 * `docs/effect-ui-migration.md`, "Onboarding screens"). The root fills the `account` slot.
 */
import { Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Stream, String as Str } from "effect"
import { toggled } from "../../../../page/onboarding/onboarding-stack"
import {
	completeStep,
	isQuickStartFinished,
	type QuickStartState,
	reopenedForPlan,
	withStack,
} from "../../../../page/onboarding/quick-start-state"
import { AppRoute } from "../../../../route/app-route"
import { hrefOf } from "../../../../route/routers"
import { Navigate } from "../../../app-requests"
import { BootSplash } from "../../../kit/BootSplash"
import { TrackCheckout } from "../pricing/messages"
import { PricingCards } from "../pricing/PricingCards"
import { currentRegion } from "../../../../platform/region"
import {
	ChooseRegion,
	FollowChosenRegion,
	LoadQuickStartState,
	QuickStartMessage,
	SaveQuickStartState,
	TrackStepCompleted,
} from "./messages"
import { arrivedState, QuickStartModel, QuickStartProps, screenStepOf, storageKeyFor } from "./model"
import { PlanStep } from "./PlanStep"
import { QuickStartScreen } from "./QuickStartView"

const QuickStartDef = Html.component({
	name: "QuickStartPage",
	props: QuickStartProps,
	model: QuickStartModel,
	message: QuickStartMessage,
	slots: ["account"],
})

const finishOf = (redirectUrl: string | undefined) =>
	Navigate.make({ url: redirectUrl ?? "/", isReplace: true })

/** This page's URL without the checkout marker. */
const clearCheckoutUrlOf = (redirectUrl: string | undefined) =>
	hrefOf(AppRoute.QuickStart({ search: { redirect_url: redirectUrl } }))

type Impl = Parameters<typeof QuickStartDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly Completed: unknown }>["Completed"]>[0]

/** A new state, saved. */
const saved = ($: Step, next: (state: QuickStartState) => QuickStartState) => {
	if ($.model.state === null) return $.model
	const state = next($.model.state)
	return $.evolve({ state }).run(SaveQuickStartState.make({ key: storageKeyFor($.props.orgId), state }))
}

/** A loaded save against a known plan: a finished one leaves for the app. */
const arrived = ($: Step, loaded: QuickStartState, hasPlan: boolean) => {
	const { state, isLeaving } = arrivedState(loaded, hasPlan)
	const next = $.evolve({ state, saveEntry: "Entered" })
	return isLeaving ? next.run(finishOf($.props.redirectUrl)) : next
}

/**
 * The page with every request as a service: the root (or a test, a lab) provides the progress store,
 * the region and Clerk requests, the pricing cards' reads and the app requests.
 */
export const QuickStartPage = QuickStartDef.make({
	init: ($) =>
		$.set({
			state: null,
			saveEntry: "Reading",
			region: { selected: currentRegion, isSaving: false, errorMessage: null },
			languageQuery: "",
			isCheckoutReturn: $.props.isCheckoutReturn,
		}).run(LoadQuickStartState.make({ key: storageKeyFor($.props.orgId) })),
	update: {
		// Someone who already finished is sent straight on; without a plan the gate would send them
		// back, so they land on the plan step instead.
		LoadedQuickStartState: ($, { state }) =>
			$.props.hasPlan === null
				? $.evolve({ state, saveEntry: "AwaitingPlan" })
				: arrived($, state, $.props.hasPlan),
		SettledPlan: ($, { hasPlan }) =>
			$.model.saveEntry !== "AwaitingPlan" || $.model.state === null
				? $.model
				: arrived($, $.model.state, hasPlan),
		ToggledLanguage: ($, { language }) =>
			saved($, (state) =>
				withStack(state, { ...state.stack, languages: toggled(state.stack.languages, language) }),
			),
		ToggledPlatform: ($, { platform }) =>
			saved($, (state) =>
				withStack(state, { ...state.stack, platforms: toggled(state.stack.platforms, platform) }),
			),
		ChangedLanguageQuery: ($, { query }) => $.evolve({ languageQuery: query }),
		ClickedContinue: ($, { step }) => {
			if ($.model.state === null) return $.model
			const hasPlan = $.props.hasPlan ?? false
			// Done without a plan (a save from before the plan came first): back to the plan step, not on.
			const completed = completeStep($.model.state, step, hasPlan)
			const state = !hasPlan && isQuickStartFinished(completed) ? reopenedForPlan(completed) : completed
			const isLast = hasPlan && isQuickStartFinished(state)
			return $.evolve({
				state,
				isCheckoutReturn: step === "plan" ? false : $.model.isCheckoutReturn,
			}).run(
				TrackStepCompleted.make({ step }),
				SaveQuickStartState.make({ key: storageKeyFor($.props.orgId), state }),
				...(isLast ? [finishOf($.props.redirectUrl)] : []),
			)
		},
		ClickedBack: ($, { to }) => saved($, (state) => ({ ...state, activeStep: to })),
		PickedRegion: ($, { region }) =>
			$.model.region.isSaving ? $.model : $.evolve({ region: { ...$.model.region, selected: region } }),
		ClickedRegionContinue: ($) =>
			$.model.region.isSaving
				? $.model
				: $.evolve({ region: { ...$.model.region, isSaving: true, errorMessage: null } }).run(
						ChooseRegion.make({ region: $.model.region.selected }),
					),
		SucceededChooseRegion: ($, { region }) => $.run(FollowChosenRegion.make({ region })),
		FailedChooseRegion: ($, { message }) =>
			$.evolve({
				region: {
					...$.model.region,
					isSaving: false,
					errorMessage: Str.trim(message) === "" ? "Could not save the data region" : message,
				},
			}),
		CompletedReloadOrganization: ($) => $.evolve({ region: { ...$.model.region, isSaving: false } }),
		// Back from Stripe with the plan already synced, before the plan step showed: recorded once.
		SawPlanUnwaited: ($) => {
			const isFinishing = $.model.state !== null && isQuickStartFinished($.model.state)
			return $.evolve({ isCheckoutReturn: false }).run(
				TrackCheckout.make({ event: "plan_checkout_returned", props: { confirmed: true } }),
				// A finished save leaves with its own replace; clearing the marker too would race it back here.
				...(isFinishing
					? []
					: [Navigate.make({ url: clearCheckoutUrlOf($.props.redirectUrl), isReplace: true })]),
			)
		},
		Completed: ($) => $.model,
	},
	subscriptions: ($) => {
		const { hasPlan } = $.props
		const state = $.model.state
		const step =
			state === null || hasPlan === null ? null : screenStepOf(state, $.props.needsRegion, hasPlan)
		return [
			// The root read the customer: the save that loaded before it is settled now.
			$.model.saveEntry === "AwaitingPlan" &&
				hasPlan !== null &&
				Subscription.make("plan-known", hasPlan, (known) =>
					Stream.make(QuickStartMessage.SettledPlan({ hasPlan: known })),
				),
			$.model.isCheckoutReturn &&
				$.props.isPlanActive &&
				step !== null &&
				step !== "plan" &&
				Subscription.make("plan-seen", true, () => Stream.make(QuickStartMessage.SawPlanUnwaited())),
		]
	},
	view: (h, model) => {
		const { props } = h
		const state = model.state
		// The splash until the progress and (past the region gate) the plan are known.
		if (state === null || (!props.needsRegion && props.hasPlan === null)) return BootSplash(h)
		const hasPlan = props.hasPlan ?? false
		const step = screenStepOf(state, props.needsRegion, hasPlan)
		return QuickStartScreen(h, {
			state,
			step,
			region: model.region,
			languageQuery: model.languageQuery,
			orgName: props.orgName,
			hasPlan,
			account: h.slots.account,
			planStep:
				step === "plan"
					? PlanStep(
							h,
							props.hasPlan === null,
							props.offer,
							PricingCards(h, {
								props: {
									orgId: props.orgId,
									offer: props.offer,
									isCheckoutReturn: model.isCheckoutReturn,
									isPlanActive: props.isPlanActive,
									clearCheckoutUrl: clearCheckoutUrlOf(props.redirectUrl),
								},
							}),
						)
					: null,
		})
	},
})
