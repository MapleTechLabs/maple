/**
 * `/quick-start`: the region gate, then stack, connect, live and team, one step at a time, resumed
 * from localStorage, then the app. A new org's trial starts by itself; the plan step shows only for a
 * lapsed org, or when that start failed. The root draws it outside the shell and fills `account`.
 */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { STARTUP_PLAN_ID, TRIAL_DURATION_DAYS, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { Number as Num, Array as Arr, Record as Rec, Stream, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { connectPollTicks } from "../model/quick-start-connect"
import { ADMIN_ONLY, isAlreadyInvited, loadingTeam, ready, selfHostedTeam } from "../model/quick-start-team"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import type { AsyncResult } from "effect/reactivity"
import { ReadSetupKeys, type SetupKeys } from "../../../queries/overview"
import { valueOf } from "../../settings/billing/model"
import { AgentHandoff } from "./AgentHandoff"
import { MigrationHandoff } from "./MigrationHandoff"
import { GetMigration } from "../../../queries/migration"
import { latestValueOf } from "../../../queries/result"
import type { ConnectKeys } from "./ConnectStep"
import { TeamPreview, TeamStep } from "./TeamStep"
import { type StackPlatform, toggled } from "../model/onboarding-stack"
import {
	completeStep,
	continueMigrating,
	deferConnect,
	isQuickStartFinished,
	type QuickStartState,
	reopenedForPlan,
	withMigrating,
	withStack,
} from "../model/quick-start-state"
import { AppRoute } from "../../../route/app-route"
import { hrefOf } from "../../../route/routers"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { BootSplash } from "../../../kit/BootSplash"
import { OpenCheckout, TrackCheckout } from "../pricing/messages"
import { PricingCards } from "../pricing/PricingCards"
import { currentRegion } from "../../../platform/region"
import {
	cardReturnTicks,
	trialEnd,
	ChooseRegion,
	FollowChosenRegion,
	LoadQuickStartState,
	QuickStartMessage,
	SaveQuickStartState,
	StartCardCheckout,
	StartTrial,
	TrackStepCompleted,
	TrackStepViewed,
	WaitForTrial,
	TrackConnectEvent,
	LoadConnectPresence,
	LoadConnected,
	SendSetupEmail,
	RefreshSetupKeys,
	SendTestTrace,
	LoadLiveFindings,
	LoadTeam,
	InviteTeammate,
	TrackMemberInvited,
	pageRestores,
	PeekOAuthReturn,
} from "./messages"
import { ConnectDrawerFrame } from "./ConnectDrawer"
import { DESKTOP_MEDIA } from "../../../context"
import { ConnectDrawerFlow } from "../../sources/connect/ConnectPage"
import {
	arrivedState,
	hasConnectArrived,
	needsOwnServices,
	ownServiceCountOf,
	initialConnect,
	type ConnectDrawer,
	flowSearchOf,
	isConfirmingCard,
	isMigratingOf,
	offeredTrialEnd,
	isPushPlatform,
	isResumable,
	isTrialStarting,
	QuickStartModel,
	QuickStartProps,
	screenStepOf,
	storageKeyFor,
} from "./model"
import type { ScreenStep } from "./Shell"
import { PlanStep, StartingTrial } from "./PlanStep"
import { isLiveOnlyTestTrace } from "./LiveStep"
import { QuickStartScreen } from "./QuickStartView"

/** The flow's key: one instance per Set up that starts a flow. */
const flowKeyOf = (drawer: ConnectDrawer) => `connect-flow-${drawer.instance}`

const QuickStartDef = Html.component({
	name: "QuickStartPage",
	props: QuickStartProps,
	model: QuickStartModel,
	message: QuickStartMessage,
	slots: ["account"],
	queries: {
		// Read once the connect step (or the live screen after it) shows; kept for the visit.
		keys: {
			query: ReadSetupKeys,
			args: ({ props, model }) =>
				isConnecting(stepOf(model, props)) ? { orgId: props.orgId } : undefined,
		},
		// Whether a copied prompt already started one; the copy itself updates it.
		migration: {
			query: GetMigration,
			args: ({ props, model }) =>
				model.state !== null &&
				isMigratingOf(model.state, props) &&
				stepOf(model, props) === "connect"
					? { orgId: props.orgId, id: null }
					: undefined,
		},
	},
	// The flow lives until it is left or replaced, open sheet or not: a dismissed one still takes
	// its create's answer and its OAuth popup's return.
	children: ({ model: { drawer }, props: { connectContext: context } }) => ({
		flow:
			drawer !== null &&
			!drawer.isExited &&
			context !== null &&
			Component.child(ConnectDrawerFlow, {
				key: flowKeyOf(drawer),
				props: {
					search: flowSearchOf(drawer.platform),
					host: "drawer",
					context,
					// The drawer's flow stacks its rail at the sheet's width on any screen.
					media: DESKTOP_MEDIA,
				},
				onEmit: {
					Exited: (): QuickStartMessage =>
						QuickStartMessage.ExitedConnectFlow({ instance: drawer.instance }),
					Created: () => QuickStartMessage.CreatedInConnectFlow({ instance: drawer.instance }),
					Connected: () => QuickStartMessage.ConnectedInConnectFlow({ instance: drawer.instance }),
				},
			}),
	}),
})

/** The step on screen, or `null` while the progress or the plan is not known. */
const stepOf = (model: QuickStartModel, props: QuickStartProps): ScreenStep | null =>
	model.state === null || (props.hasPlan === null && !props.needsRegion)
		? null
		: screenStepOf(model.state, props.needsRegion, props.hasPlan ?? false)

/** The step someone is looking at: not the trial starting, nor a finished save on its way to the app. */
const viewedStepOf = (model: QuickStartModel, props: QuickStartProps): ScreenStep | null => {
	const step = stepOf(model, props)
	const isLeaving = step === "team" && model.state !== null && isQuickStartFinished(model.state)
	return isLeaving || (step === "plan" && isTrialStarting(model, props)) ? null : step
}

/** The connect step and the live screen after it read what is arriving. */
const isConnecting = (step: ScreenStep | null): boolean => step === "connect" || step === "live"

/** How many signals the last presence read found arriving. */
const presentCount = (model: QuickStartModel): number =>
	Arr.filter(
		Rec.values(AsyncData.getOrElse(model.connect.presence, () => ({}))),
		(presence) => presence.status === "present",
	).length

/** Leaves for where a product sent them from, a migration they started, or the app. */
const finishOf = (props: QuickStartProps, state: QuickStartState) =>
	Navigate.make({
		url:
			props.redirectUrl ??
			(isMigratingOf(state, props) ? hrefOf(AppRoute.Migration({ search: {} })) : "/"),
		isReplace: true,
	})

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
	return isLeaving ? next.run(finishOf($.props, state)) : next
}

/**
 * Opens the drawer on `platform`, unless it is open already or there is no org to connect for. A push
 * source dismissed mid-way resumes (its create, its one-time token); anything else starts a new flow,
 * which reads the integration afresh.
 */
const openedDrawer = ($: Step, platform: StackPlatform) => {
	const previous = $.model.drawer
	const current = $.model.state
	if ($.props.connectContext === null || previous?.isOpen === true || current === null) return $.model
	// A suggested provider becomes a pick, so its connection is read and counted like any other.
	const isPicked = current.stack.platforms.includes(platform)
	const state = isPicked
		? current
		: withStack(current, {
				...current.stack,
				platforms: Arr.append(current.stack.platforms, platform),
			})
	return $.evolve({
		state,
		drawer:
			previous !== null && isResumable(previous, platform)
				? { ...previous, isOpen: true }
				: {
						platform,
						isOpen: true,
						instance: Num.increment(previous?.instance ?? 0),
						isExited: false,
						hasCreated: false,
					},
	}).run(...(isPicked ? [] : [SaveQuickStartState.make({ key: storageKeyFor($.props.orgId), state })]))
}

/** The picked providers read again: a closed sheet may have connected one. */
const rereadConnected = ($: Step) => {
	const platforms = $.model.state?.stack.platforms ?? []
	return platforms.length === 0 ? [] : [LoadConnected.make({ orgId: $.props.orgId, platforms })]
}

/** The open flow's drawer, or `null` for a replaced flow's late word. */
const flowDrawer = ($: Step, instance: number): ConnectDrawer | null =>
	$.model.drawer?.instance === instance ? $.model.drawer : null

/** The flow made its source: the row reads Connected for the visit. */
const madeSource = ($: Step, drawer: ConnectDrawer, hasCreated: boolean) =>
	$.evolve({
		drawer: { ...drawer, hasCreated: drawer.hasCreated || hasCreated },
		connect: { ...$.model.connect, connected: { ...$.model.connect.connected, [drawer.platform]: true } },
	})

/** A push source made after its sheet was dismissed: Show token reopens it. */
const resumableOf = (drawer: ConnectDrawer | null): ReadonlyArray<StackPlatform> =>
	drawer !== null &&
	drawer.hasCreated &&
	!drawer.isOpen &&
	isPushPlatform(drawer.platform) &&
	isResumable(drawer, drawer.platform)
		? [drawer.platform]
		: []

/** The keys query as the connect step reads it. */
const keysOf = (result: AsyncResult.AsyncResult<SetupKeys>): ConnectKeys =>
	valueOf(result) ?? { _tag: "Pending" }

/** This page's address, for the phone note's Copy link: setup carries on from a computer. */
const setupLinkOf = () =>
	`${typeof window === "undefined" ? "" : window.location.origin}${hrefOf(AppRoute.QuickStart({ search: {} }))}`

/**
 * The page with every request as a service: the root (or a test, a lab) provides the progress store,
 * the region and Clerk requests, the pricing cards' reads and the app requests.
 */
export const QuickStartPage = QuickStartDef.make({
	init: ($) =>
		$.set({
			state: null,
			saveEntry: "Reading",
			trial: "Idle",
			region: { selected: currentRegion, isSaving: false, errorMessage: null },
			languageQuery: "",
			isCheckoutReturn: $.props.isCheckoutReturn,
			connect: initialConnect,
			setupEmail: { _tag: "Idle" },
			isAddingCard: false,
			endedTrialAt: null,
			live: AsyncData.Idle(),
			team: isClerkAuthEnabled ? loadingTeam() : selfHostedTeam(),
			drawer: null,
		}).run(LoadQuickStartState.make({ key: storageKeyFor($.props.orgId) }), PeekOAuthReturn.make()),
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
		RequestedTrial: ($) =>
			$.model.trial === "Idle"
				? $.evolve({ trial: "Starting" }).run(StartTrial.make(), WaitForTrial.make({}))
				: $.model,
		// The step moves on once the root has read the customer again and `hasPlan` turns true.
		StartedTrial: ($) =>
			$.run(
				RefreshCustomer.make({
					toast: {
						type: "success",
						title: `Your ${TRIAL_DURATION_DAYS}-day trial is on`,
						description: `${TRIAL_SIGNAL_GB} GB each of logs, traces and metrics. No credit card needed.`,
					},
				}),
			),
		// The start may have gone through with only its answer lost: the re-read then leaves the cards.
		RefusedTrial: ($) => $.evolve({ trial: "Cards" }).run(RefreshCustomer.make({})),
		ElapsedTrialWait: ($) => (isTrialStarting($.model, $.props) ? $.evolve({ trial: "Cards" }) : $.model),
		ViewedStep: ($, { step }) => $.run(TrackStepViewed.make({ step })),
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
			const isMigrating = isMigratingOf($.model.state, $.props)
			const completed =
				isMigrating && step === "connect"
					? continueMigrating($.model.state)
					: completeStep($.model.state, step, hasPlan)
			const state = !hasPlan && isQuickStartFinished(completed) ? reopenedForPlan(completed) : completed
			const isLast = hasPlan && isQuickStartFinished(state)
			return $.evolve({
				state,
				isCheckoutReturn: step === "plan" ? false : $.model.isCheckoutReturn,
			}).run(
				TrackStepCompleted.make({ step }),
				SaveQuickStartState.make({ key: storageKeyFor($.props.orgId), state }),
				...(isLast ? [finishOf($.props, state)] : []),
			)
		},
		ToggledMigrating: ($) => saved($, (state) => withMigrating(state, state.isMigrating !== true)),
		// Only while nothing has arrived: with data, Continue is the way on.
		ClickedDeferConnect: ($) => {
			if (
				$.model.state === null ||
				hasConnectArrived($.model.connect, $.model.live, $.model.state.stack.platforms)
			)
				return $.model
			const state = deferConnect($.model.state)
			const save = SaveQuickStartState.make({ key: storageKeyFor($.props.orgId), state })
			// Back from the team step and "later" again is the same deferral, counted once.
			return $.model.state.completedSteps.connect === true
				? $.evolve({ state }).run(save)
				: $.evolve({ state }).run(
						TrackConnectEvent.make({
							event: "onboarding_step_deferred",
							props: {
								step: "connect",
								sent_test_trace: $.model.connect.testTrace._tag === "Sent",
								setup_tab: $.model.connect.isByHandOpen ? $.model.connect.setupTab : "agent",
							},
						}),
						save,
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
		SucceededChooseRegion: ($, { region }) =>
			$.run(TrackStepCompleted.make({ step: "region" }), FollowChosenRegion.make({ region })),
		FailedChooseRegion: ($, { message }) =>
			$.evolve({
				region: {
					...$.model.region,
					isSaving: false,
					errorMessage: Str.trim(message) === "" ? "Couldn't save the data region" : message,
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
		ClickedRetryKeys: ($) => $.run(RefreshSetupKeys.make()),
		ElapsedConnectPoll: ($) => {
			const platforms = $.model.state?.stack.platforms ?? []
			return $.evolve({
				connect: { ...$.model.connect, polls: Num.increment($.model.connect.polls) },
			}).run(
				LoadConnectPresence.make({ orgId: $.props.orgId }),
				...(platforms.length === 0 ? [] : [LoadConnected.make({ orgId: $.props.orgId, platforms })]),
			)
		},
		// Traces alone may be onboarding's test trace: the services behind them say whose they are.
		LoadedPresence: ($, { result }) => {
			const connect = {
				...$.model.connect,
				presence: AsyncData.settle($.model.connect.presence, result),
			}
			// Only the connect step waits on it; the live step reads its findings itself.
			return stepOf({ ...$.model, connect }, $.props) === "connect" &&
				needsOwnServices(connect, $.model.live, $.model.state?.stack.platforms ?? [])
				? $.evolve({
						connect,
						live: AsyncData.isIdle($.model.live) ? AsyncData.Loading() : $.model.live,
					}).run(LoadLiveFindings.make({ timeZone: "UTC" }))
				: $.evolve({ connect })
		},
		// Connected stays connected for the visit: a list read before a fresh create cannot untick it.
		LoadedConnected: ($, { connected }) => {
			const previous = $.model.connect.connected
			const merged = Rec.map(
				{ ...previous, ...connected },
				(isConnected, platform) => isConnected || previous[platform] === true,
			)
			return $.evolve({ connect: { ...$.model.connect, connected: merged } })
		},
		ClickedSendTestTrace: ($, { apiKey }) =>
			$.model.connect.testTrace._tag === "Sending"
				? $.model
				: $.evolve({ connect: { ...$.model.connect, testTrace: { _tag: "Sending" } } }).run(
						SendTestTrace.make({ apiKey }),
					),
		// The span takes minutes to be queryable, so the step's own poll picks it up.
		SucceededSendTestTrace: ($) =>
			$.evolve({ connect: { ...$.model.connect, testTrace: { _tag: "Sent" } } }).run(
				TrackConnectEvent.make({ event: "onboarding_test_trace_sent", props: {} }),
			),
		FailedSendTestTrace: ($, { message }) =>
			$.evolve({ connect: { ...$.model.connect, testTrace: { _tag: "Failed", message } } }),
		// Unfolding shows a tab, so it counts as picking it; folding is not a pick.
		ToggledByHand: ($) => {
			const { connect } = $.model
			const next = $.evolve({ connect: { ...connect, isByHandOpen: !connect.isByHandOpen } })
			return connect.isByHandOpen
				? next
				: next.run(
						TrackConnectEvent.make({
							event: "onboarding_setup_tab_picked",
							props: { tab: connect.setupTab },
						}),
					)
		},
		PickedSetupTab: ($, { value }) =>
			value === $.model.connect.setupTab
				? $.model
				: $.evolve({ connect: { ...$.model.connect, setupTab: value } }).run(
						TrackConnectEvent.make({
							event: "onboarding_setup_tab_picked",
							props: { tab: value },
						}),
					),
		PickedPackageTab: ($, { value }) => $.evolve({ connect: { ...$.model.connect, packageTab: value } }),
		PickedFramework: ($, { framework }) =>
			saved($, (state) => ({ ...state, selectedFramework: framework })),
		CopiedSnippet: ($, { snippet }) =>
			$.run(TrackConnectEvent.make({ event: "onboarding_snippet_copied", props: { snippet } })),
		CopiedSetupLink: ($) =>
			$.run(TrackConnectEvent.make({ event: "onboarding_setup_link_copied", props: {} })),
		ClickedEmailSetup: ($, { surface }) =>
			$.model.setupEmail._tag === "Sending"
				? $.model
				: $.evolve({ setupEmail: { _tag: "Sending" } }).run(SendSetupEmail.make({ surface })),
		SucceededEmailSetup: ($, { surface }) =>
			$.evolve({ setupEmail: { _tag: "Sent" } }).run(
				TrackConnectEvent.make({ event: "onboarding_setup_emailed", props: { surface } }),
			),
		FailedEmailSetup: ($, { message }) => $.evolve({ setupEmail: { _tag: "Failed", message } }),
		RequestedLiveFindings: ($) =>
			$.evolve({ live: AsyncData.isSuccess($.model.live) ? $.model.live : AsyncData.Loading() }).run(
				LoadLiveFindings.make({ timeZone: "UTC" }),
			),
		// Reads overlap while traces wait on their services: a late older one cannot take back services already seen.
		LoadedLiveFindings: ($, { result }) => {
			const live = AsyncData.settle($.model.live, result)
			return ownServiceCountOf($.model.live) > 0 && ownServiceCountOf(live) === 0
				? $.model
				: $.evolve({ live })
		},
		ClickedAddCard: ($) =>
			$.model.isAddingCard ? $.model : $.evolve({ isAddingCard: true }).run(StartCardCheckout.make()),
		SucceededCardCheckout: ($, { url }) =>
			url === null
				? $.evolve({ isAddingCard: false }).run(
						RefreshCustomer.make({
							toast: { type: "success", title: "Your plan is set", description: "" },
						}),
					)
				: $.run(
						TrackCheckout.make({
							event: "plan_checkout_started",
							props: { plan_id: STARTUP_PLAN_ID, surface: "live_step" },
						}),
						OpenCheckout.make({ url }),
					),
		FailedCardCheckout: ($, { message }) =>
			$.evolve({ isAddingCard: false }).run(
				ShowToast.make({ type: "error", title: "Couldn't open the checkout", description: message }),
			),
		RestoredPage: ($) => $.evolve({ isAddingCard: false }),
		ElapsedCardPoll: ($) =>
			isConfirmingCard($.model, $.props) ? $.run(RefreshCustomer.make({})) : $.model,
		ElapsedCardWait: ($) =>
			isConfirmingCard($.model, $.props)
				? $.evolve({ isCheckoutReturn: false }).run(
						TrackCheckout.make({ event: "plan_checkout_returned", props: { confirmed: false } }),
						Navigate.make({ url: clearCheckoutUrlOf($.props.redirectUrl), isReplace: true }),
						ShowToast.make({
							type: "info",
							title: "Your card is still being confirmed",
							description: "This can take a few minutes. Your trial keeps running meanwhile.",
						}),
					)
				: $.model,
		EndedTrial: ($, { endsAt }) => $.evolve({ endedTrialAt: endsAt }).run(RefreshCustomer.make({})),
		ClickedSetUp: ($, { platform }) => openedDrawer($, platform),
		FoundOAuthReturn: ($, { platform }) => openedDrawer($, platform),
		ClosedConnectDrawer: ($) => {
			const { drawer } = $.model
			return drawer === null || !drawer.isOpen
				? $.model
				: $.evolve({ drawer: { ...drawer, isOpen: false } }).run(...rereadConnected($))
		},
		ExitedConnectFlow: ($, { instance }) => {
			const drawer = flowDrawer($, instance)
			return drawer === null
				? $.model
				: $.evolve({ drawer: { ...drawer, isOpen: false, isExited: true } }).run(
						...rereadConnected($),
					)
		},
		CreatedInConnectFlow: ($, { instance }) => {
			const drawer = flowDrawer($, instance)
			return drawer === null ? $.model : madeSource($, drawer, true)
		},
		ConnectedInConnectFlow: ($, { instance }) => {
			const drawer = flowDrawer($, instance)
			return drawer === null ? $.model : madeSource($, drawer, false)
		},
		RequestedTeam: ($) => $.evolve({ team: loadingTeam() }).run(LoadTeam.make()),
		LoadedTeam: ($, { name, canManage, invitations }) =>
			$.evolve({ team: ready(name, invitations, canManage, canManage ? null : ADMIN_ONLY) }),
		ChangedTeammateEmail: ($, { value }) => $.evolve({ team: { ...$.model.team, email: value } }),
		// One invitation at a time: a second submit while one is out is dropped.
		SubmittedInvite: ($) => {
			const { team } = $.model
			const email = Str.trim(team.email)
			return !team.canManage || team.pending !== null || email === "" || isAlreadyInvited(team)
				? $.model
				: $.evolve({ team: { ...team, pending: "invite", feedback: null } }).run(
						InviteTeammate.make({ email }),
					)
		},
		SucceededInvite: ($, { email }) =>
			$.evolve({
				team: {
					...$.model.team,
					pending: null,
					email: "",
					invited: [...$.model.team.invited, email],
					feedback: { message: `Invitation sent to ${email}.`, isError: false },
				},
			}).run(TrackMemberInvited.make()),
		FailedInvite: ($, { message }) =>
			$.evolve({ team: { ...$.model.team, pending: null, feedback: { message, isError: true } } }),
		Completed: ($) => $.model,
	},
	subscriptions: ($) => {
		const { hasPlan } = $.props
		const state = $.model.state
		const step =
			state === null || hasPlan === null ? null : screenStepOf(state, $.props.needsRegion, hasPlan)
		const platforms = Arr.join(state?.stack.platforms ?? [], ",")
		const viewed = viewedStepOf($.model, $.props)
		return [
			isTrialStarting($.model, $.props) &&
				Subscription.make("trial", true, () => Stream.make(QuickStartMessage.RequestedTrial())),
			viewed !== null &&
				Subscription.make("step-viewed", viewed, (shown) =>
					Stream.make(QuickStartMessage.ViewedStep({ step: shown })),
				),
			// Presence and the picked providers: at once, then on a backing-off poll while the step shows.
			isConnecting(step) &&
				Subscription.make("connect-poll", platforms, () =>
					Stream.concat(Stream.make(undefined), connectPollTicks()).pipe(
						Stream.map(() => QuickStartMessage.ElapsedConnectPoll()),
					),
				),
			// The live screen reads its findings when it shows, and again when a new signal arrives.
			step === "live" &&
				Subscription.make("live-findings", presentCount($.model), () =>
					Stream.make(QuickStartMessage.RequestedLiveFindings()),
				),
			// When only the synthetic test trace has arrived so far, keep polling findings until
			// an own service shows up (adding an own trace leaves `presentCount` at 1).
			step === "live" &&
				isLiveOnlyTestTrace($.model.connect, $.model.live) &&
				Subscription.make("live-findings-poll", true, () =>
					connectPollTicks().pipe(Stream.map(() => QuickStartMessage.RequestedLiveFindings())),
				),
			step === "team" &&
				isClerkAuthEnabled &&
				Subscription.make("team", true, () => Stream.make(QuickStartMessage.RequestedTeam())),
			// The root read the customer: the save that loaded before it is settled now.
			$.model.saveEntry === "AwaitingPlan" &&
				hasPlan !== null &&
				Subscription.make("plan-known", hasPlan, (known) =>
					Stream.make(QuickStartMessage.SettledPlan({ hasPlan: known })),
				),
			isConfirmingCard($.model, $.props) &&
				Subscription.make("card-return", true, () => cardReturnTicks),
			step === "live" &&
				offeredTrialEnd($.model, $.props) !== null &&
				Subscription.make("trial-end", offeredTrialEnd($.model, $.props), (endsAt) =>
					endsAt === null ? Stream.empty : trialEnd(endsAt),
				),
			$.model.isAddingCard && Subscription.make("page-restores", true, () => pageRestores),
			$.model.isCheckoutReturn &&
				$.props.isPlanActive &&
				!isConfirmingCard($.model, $.props) &&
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
		const isStarting = isTrialStarting(model, props)
		const keys = keysOf(h.queries.keys)
		const isMigrating = isMigratingOf(state, props)
		const migration = latestValueOf(h.queries.migration)
		// The email carries the prompt for a new setup.
		const setupEmail =
			props.canEmailSetup && keys._tag !== "Denied" && !isMigrating ? model.setupEmail : null
		return QuickStartScreen(h, {
			state,
			step,
			region: model.region,
			languageQuery: model.languageQuery,
			orgName: props.orgName,
			// A lapsed org's cards, or a new one's whose trial did not start by itself.
			showsPlan: !props.needsRegion && !hasPlan && !isStarting,
			hasSmartAlerts: props.connectContext?.hasSmartAlerts === true,
			connect: model.connect,
			setupEmail,
			keys,
			live: model.live,
			trialEndsAt: offeredTrialEnd(model, props),
			isAddingCard: model.isAddingCard || isConfirmingCard(model, props),
			invited: model.team.invited.length,
			migrating: !props.hasMigrations
				? null
				: {
						isOn: isMigrating,
						isStarted:
							migration !== null &&
							migration.finished_at === null &&
							migration.stopped_at === null,
					},
			resumable: resumableOf(model.drawer),
			setupLink: setupLinkOf(),
			account: h.slots.account,
			agentPrompt: h.div.children(
				isMigrating
					? MigrationHandoff(h, {
							key: "migration-handoff",
							props: {
								orgId: props.orgId,
								requiresSession: props.connectContext?.requiresSession === true,
							},
						})
					: null,
				isMigrating
					? null
					: AgentHandoff(h, {
							key: "agent-handoff",
							props: {
								surface: "connect_step",
								publicKey: keys._tag === "Ready" ? keys.publicKey : "",
								showsProgress: true,
								isCompact: false,
							},
						}),
			),
			teamStep: TeamStep(
				h,
				model.team,
				state.connectDeferred === true || isMigrating ? "connect" : "live",
				// Someone who put the connect step off lands here: the setup can follow them by email.
				state.connectDeferred === true ? setupEmail : null,
				setupLinkOf(),
				isMigrating && props.redirectUrl === undefined
					? "Go to the migration"
					: `Go to ${props.orgName}`,
			),
			teamPreview: TeamPreview(h),
			drawer: ConnectDrawerFrame(h, {
				isOpen: model.drawer?.isOpen === true,
				onClose: QuickStartMessage.ClosedConnectDrawer(),
				flow: () => h.children.flow(),
			}),
			planStep:
				step !== "plan"
					? null
					: isStarting
						? StartingTrial(h, props.orgName)
						: PlanStep(
								h,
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
							),
		})
	},
})
