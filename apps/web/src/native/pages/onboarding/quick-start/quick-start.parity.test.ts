// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/quick-start` state's HTML is held to the baseline the Foldkit screen draws inside the onboarding
// container (`__parity__/<state>.html`): every step (region, plan, stack, connect, live, team) and the
// variants each one branches on. The account cluster is the container's; here it is the bare label.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, pipe, Schema, String as Str } from "effect"
import { AsyncData } from "foldkit"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as PricingCardsView from "../../../../page/onboarding/pricing-cards-view"
import * as Foldkit from "../../../../page/onboarding/quick-start"
import * as QuickStartTeamView from "../../../../page/onboarding/quick-start-team-view"
import * as QuickStartView from "../../../../page/onboarding/quick-start-view"
import {
	DEFAULT_QUICK_START_STATE as DEFAULT_STATE,
	QuickStartState,
	resolveQuickStartStep,
} from "../../../../page/onboarding/quick-start-state"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListBillingPlans } from "../../../queries/settings-billing"
import {
	AttachOnboardingPlan,
	Offer,
	OpenCheckout,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pricing/messages"
import { PricingCards } from "../pricing/PricingCards"
import { LiveData } from "../../../../page/onboarding/quick-start-live"
import { Team } from "../../../../page/onboarding/quick-start-team"
import { AgentModel } from "./agent-messages"
import { TeamPreview, TeamStep } from "./TeamStep"
import { AgentPromptView } from "./AgentHandoff"
import { QuickStartMessage, RegionChoice } from "./messages"
import { ConnectData, ConnectKeys } from "./model"
import { PlanStep } from "./PlanStep"
import { QuickStartScreen } from "./QuickStartView"
import { ConnectDrawerFrame } from "./ConnectDrawer"
import {
	connectFixtureLayer,
	connectFixtureProps,
	seededConnectPage,
} from "../../sources/connect/connect-fixtures"
import { CONNECT_SOURCES } from "../../sources/connect/connect-states"
import { ALL_ABSENT } from "../../integrations/hub-states"
import { type State, STATES } from "./parity-states"

const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding:QuickStart",
			model: state.model,
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>(
				(model, inner) =>
					QuickStartView.view(inner, model, {
						accountCluster: (label) => QuickStartView.accountClusterOf(inner, [label]),
						needsRegion: state.needsRegion,
						hasPlan: state.hasPlan,
						timeZone: "UTC",
						orgName: state.orgName,
						teamStep: (orgName) => QuickStartTeamView.teamStep(inner, model.team, orgName),
						planStep: QuickStartTeamView.planStep(
							inner,
							state.isCustomerLoading,
							state.offer,
							inner.submodel({
								slotId: "quick-start-pricing",
								model: model.pricing,
								view: PricingCardsView.view,
								viewInputs: { offer: state.offer },
								toParentMessage: (message) => Foldkit.Message.GotPricingMessage({ message }),
							}),
						),
					}) ?? inner.empty,
			),
			toParentMessage: Onboarding.toQuickStart,
		}),
	)

const ProbeProps = Schema.Struct({
	state: QuickStartState,
	needsRegion: Schema.Boolean,
	hasPlan: Schema.Boolean,
	region: RegionChoice,
	languageQuery: Schema.String,
	orgName: Schema.String,
	isCustomerLoading: Schema.Boolean,
	offer: Offer,
	connect: ConnectData,
	keys: ConnectKeys,
	agent: AgentModel,
	live: LiveData.schema,
	invited: Schema.Finite,
	team: Team,
	/** The connect drawer open on Cloudflare's flow. */
	isDrawerOpen: Schema.Boolean,
})

/** The drawer's flow as the Foldkit state opens it: Cloudflare, before it is authorized. */
const DRAWER_CASE = {
	integration: "cloudflare",
	list: CONNECT_SOURCES,
	statuses: ALL_ABSENT,
	host: "drawer",
} as const

const DrawerFlowProbe = seededConnectPage(DRAWER_CASE)

const Probe = Html.component({
	name: "QuickStartProbe",
	props: ProbeProps,
	model: Schema.Struct({}),
	message: QuickStartMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const { props } = h
		return QuickStartScreen(h, {
			state: props.state,
			step: props.needsRegion ? "region" : resolveQuickStartStep(props.state, props.hasPlan),
			region: props.region,
			languageQuery: props.languageQuery,
			orgName: props.orgName,
			hasPlan: props.hasPlan,
			connect: props.connect,
			keys: props.keys,
			live: props.live,
			invited: props.invited,
			resumable: [],
			setupLink: "/quick-start",
			agentPrompt: AgentPromptView(h, {
				model: props.agent,
				surface: "connect_step",
				publicKey: props.keys._tag === "Ready" ? props.keys.publicKey : "",
				toMessage: () => QuickStartMessage.Completed(),
				showsProgress: true,
			}),
			teamStep: TeamStep(h, props.team, props.orgName),
			teamPreview: TeamPreview(h),
			drawer: ConnectDrawerFrame(h, {
				isOpen: props.isDrawerOpen,
				onClose: QuickStartMessage.ClosedConnectDrawer(),
				flow: () =>
					DrawerFlowProbe(h, {
						key: "connect-flow-1",
						props: connectFixtureProps("org_parity", DRAWER_CASE),
					}),
			}),
			account: undefined,
			planStep: PlanStep(
				h,
				props.isCustomerLoading,
				props.offer,
				PricingCards(h, {
					props: {
						orgId: "org_acme",
						offer: props.offer,
						isCheckoutReturn: false,
						isPlanActive: false,
						clearCheckoutUrl: "/quick-start",
					},
				}),
			),
		})
	},
})

/** The Foldkit connect state as the native screen reads it. */
const connectOf = ({ model }: State) => {
	const { agent } = model.connect
	return {
		connect: {
			testTrace: model.connect.testTrace,
			presence: model.connect.presence,
			connected: model.connect.connected,
			setupTab: model.connect.setupTabs.selected,
			packageTab: model.connect.packageTabs.selected,
		},
		keys: model.connect.keys,
		agent: {
			copyStatus: agent.copy.status,
			generation: agent.copy.generation,
			isMinting: agent.isMinting,
			copiedPrompt: agent.copiedPrompt,
			isCopyFailed: agent.isCopyFailed,
			isPromptShown: agent.isPromptShown,
			isTrackingUnavailable: agent.isTrackingUnavailable,
			run: agent.run,
			isRunMissing: agent.isRunMissing,
			arm: agent.arm,
		},
		live: model.live,
		invited: model.team.invited.length,
		team: model.team,
		isDrawerOpen: model.drawer !== null,
	}
}

/**
 * The states the native screen is held to: all of them. `connect-drawer-open` draws the native
 * `/sources/new` flow (`host: "drawer"`) in the sheet; the flow's header and panel sit in one
 * `display: contents` div (an Effect UI component has one root), the one intended difference.
 */
const PORTED = new Set([
	"connect-drawer-open",
	"region",
	"region-saving",
	"region-refused",
	"plan-customer-loading",
	"plan",
	"plan-subscribe",
	"stack-empty",
	"stack-picked",
	"stack-searching",
	"connect-keys-pending",
	"connect",
	"connect-keys-failed",
	"connect-languages-only",
	"connect-agent-waiting",
	"connect-agent-progress",
	"connect-agent-completed",
	"connect-agent-expired",
	"live-waiting",
	"live-findings",
	"team",
	"team-loading",
	"team-self-hosted",
	"team-invited",
	"team-member",
])

const native = (state: State) =>
	componentHtml(
		Probe,
		{
			state: state.model.state ?? DEFAULT_STATE,
			needsRegion: state.needsRegion,
			hasPlan: state.hasPlan,
			region: state.model.region,
			languageQuery: state.model.languageQuery,
			orgName: state.orgName,
			isCustomerLoading: state.isCustomerLoading,
			offer: state.offer,
			...connectOf(state),
		},
		Layer.mergeAll(
			// The catalog the state's cards hold, or a read still out.
			ListBillingPlans.toLayer(() =>
				AsyncData.match(state.model.pricing.plans, {
					onIdle: () => Effect.never,
					onLoading: () => Effect.never,
					onRefreshing: (response) => Effect.succeed(response.plans),
					onStale: ({ data }) => Effect.succeed(data.plans),
					onSuccess: (response) => Effect.succeed(response.plans),
					onFailure: (failure) => Effect.fail(failure),
				}),
			),
			AttachOnboardingPlan.toLayer(() => Effect.never),
			RefreshCatalogPlans.toLayer(() => Effect.void),
			OpenCheckout.toLayer(() => Effect.void),
			TrackCheckout.toLayer(() => Effect.void),
			RefreshCustomer.toLayer(() => Effect.void),
			ShowToast.toLayer(() => Effect.void),
			Navigate.toLayer(() => Effect.void),
			connectFixtureLayer(DRAWER_CASE),
		),
	)

const DRAWER_STATE = "connect-drawer-open"
const SHEET_HEADER = '<div class="flex flex-col gap-2 p-6'
const SHEET_CLOSE = '<button aria-label="Close"'

/**
 * The intended difference in `connect-drawer-open`: the flow's header and panel sit in one
 * `display: contents` div inside the sheet (an Effect UI component has one root). The baseline stays
 * the Foldkit screen's, which this test still holds.
 */
const withFlowWrapper = (html: string): string =>
	pipe(
		html,
		Str.replace(SHEET_CLOSE, `</div>${SHEET_CLOSE}`),
		Str.replace(SHEET_HEADER, `<div class="contents">${SHEET_HEADER}`),
	)

describe("quick start parity", () => {
	it("the Foldkit screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI screen draws each ported state's baseline", async () => {
		await Promise.all(
			Arr.map(
				Arr.filter(STATES, (state) => PORTED.has(state.name) && state.name !== DRAWER_STATE),
				async (state) =>
					expect(await native(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI screen draws the open drawer as the Foldkit one, its flow in one wrapper", async () => {
		const [state] = Arr.filter(STATES, ({ name }) => name === DRAWER_STATE)
		if (state === undefined) return expect.unreachable(`no ${DRAWER_STATE} state`)
		expect(await native(state)).toBe(withFlowWrapper(await foldkit(state)))
	})
})
