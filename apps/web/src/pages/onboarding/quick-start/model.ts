/** `/quick-start`'s props and Model, and the progress rules its update follows. */
import { Number as Num, Array as Arr, Schema } from "effect"
import {
	isQuickStartFinished,
	QuickStartState,
	reopenedForPlan,
	resolveQuickStartStep,
	storageKeyOf,
} from "../model/quick-start-state"
import { Option } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, SignalPresenceData } from "@maple/views/data/signal-presence"
import * as AsyncData from "@maple/views/data/async-data"
import { TestTrace } from "../model/quick-start-connect"
export { TestTrace }
import { LiveData } from "../model/quick-start-live"
import { Team } from "../model/quick-start-team"
import { Offer } from "../pricing/messages"
import { Platform, RegionChoice, SaveEntry, TrialStart } from "./messages"
import type { ScreenStep } from "./Shell"
import type { StackPlatform } from "../model/onboarding-stack"
import { NativePageContext } from "../../../context"

/** The drawer's `/sources/new` flow: one per Set up, kept alive while the sheet is dismissed. */
export const ConnectDrawer = Schema.Struct({
	platform: Platform,
	isOpen: Schema.Boolean,
	/** Bumped for each new flow: it keys the flow, and a replaced flow's results are dropped. */
	instance: Schema.Finite,
	/** Left by Done or Back: the flow is over, and the next Set up starts another. */
	isExited: Schema.Boolean,
	/** A push source was made in it: its one-time token is still on its step. */
	hasCreated: Schema.Boolean,
})
export type ConnectDrawer = typeof ConnectDrawer.Type

/** Kubernetes and Docker push with a source token; the rest are data integrations Maple connects to. */
const PUSH_PLATFORMS: ReadonlyArray<StackPlatform> = ["kubernetes", "docker"]

export const isPushPlatform = (platform: StackPlatform): boolean => PUSH_PLATFORMS.includes(platform)

/** A push source dismissed mid-way for this platform: Set up (or Show token) reopens it as it was. */
export const isResumable = (drawer: ConnectDrawer | null, platform: StackPlatform): boolean =>
	drawer !== null && drawer.platform === platform && !drawer.isExited && isPushPlatform(platform)

/** The flow's search on `/sources/new`: a push platform, or an integration. */
export const flowSearchOf = (platform: StackPlatform) =>
	platform === "kubernetes" || platform === "docker" ? { platform } : { integration: platform }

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
	/** When the running no-card trial ends; `null` off it (a card is on file, or there is no billing). */
	trialEndsAt: Schema.NullOr(Schema.Finite),
	/** The viewer may add the card (`billing:manage`); others are not asked for one. */
	canManageBilling: Schema.Boolean,
	/** Opened with `?checkout=complete`. */
	isCheckoutReturn: Schema.Boolean,
	/** The org's name, or "Your team" without one. */
	orgName: Schema.String,
	timeZone: Schema.String,
	/** Where the last step sends them (`redirect_url`, else home). */
	redirectUrl: Schema.optional(Schema.String),
	/** "Email me the setup" can work: self-hosted accounts have no address to send it to. */
	canEmailSetup: Schema.Boolean,
	/** The org is in the `migrations` rollout: the connect step offers to move over from other tools. */
	hasMigrations: Schema.Boolean,
	/** The active org's page context, for the drawer's connect flow; `null` keeps the drawer shut. */
	connectContext: Schema.NullOr(NativePageContext),
})
export type QuickStartProps = typeof QuickStartProps.Type

/** The ingest keys as the connect step reads them: still out, read, denied, or failed. */
export const ConnectKeys = Schema.Union([
	Schema.TaggedStruct("Pending", {}),
	/** `privateKey` is null for a member: they read the public key only, which sends from servers too. */
	Schema.TaggedStruct("Ready", { privateKey: Schema.NullOr(Schema.String), publicKey: Schema.String }),
	Schema.TaggedStruct("Denied", {}),
	Schema.TaggedStruct("Failed", { failure: LoadFailure }),
])

/** "Email me the setup": not asked for, on its way, sent, or refused with the reason. */
export const SetupEmail = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Sending", {}),
	Schema.TaggedStruct("Sent", {}),
	Schema.TaggedStruct("Failed", { message: Schema.String }),
])
export type SetupEmail = typeof SetupEmail.Type

/** The connect and live steps' state: the test trace, what is arriving, which providers are connected. */
export const ConnectData = Schema.Struct({
	testTrace: TestTrace,
	presence: SignalPresenceData.schema,
	/** Connected stays connected for the visit: a list read before a fresh create cannot untick it. */
	connected: Schema.Record(Schema.String, Schema.Boolean),
	/** The by-hand guide is unfolded: the agent prompt above it is the way in until then. */
	isByHandOpen: Schema.Boolean,
	/** The by-hand guide's tab: `install` or `instrument`. */
	setupTab: Schema.String,
	packageTab: Schema.String,
	/** Polls so far this visit: how long the first reads have been given. */
	polls: Schema.Finite,
})
export type ConnectData = typeof ConnectData.Type

export const initialConnect: ConnectData = {
	testTrace: { _tag: "Idle" },
	presence: AsyncData.Idle(),
	connected: {},
	isByHandOpen: false,
	setupTab: "install",
	packageTab: "npm",
	polls: 0,
}

/** The live findings' count of services the org runs itself; none before they are read. */
export const ownServiceCountOf = (live: LiveData): number =>
	Option.match(AsyncData.getData(live), { onNone: () => 0, onSome: (findings) => findings.ownServiceCount })

const isTracing = (connect: ConnectData): boolean =>
	presenceOf(connect.presence, "traces").status === "present"

/**
 * The org's own telemetry is arriving. Onboarding's test trace is a trace too, so traces count once
 * a service of the org's own sends them.
 */
export const hasOwnData = (connect: ConnectData, live: LiveData): boolean => {
	const isPresent = (signal: "logs" | "metrics" | "sessions") =>
		presenceOf(connect.presence, signal).status === "present"
	return (
		(isTracing(connect) && ownServiceCountOf(live) > 0) ||
		isPresent("logs") ||
		isPresent("metrics") ||
		isPresent("sessions")
	)
}

/** The connect step has something to show: the org's own telemetry, or a picked provider connected. */
export const hasConnectArrived = (
	connect: ConnectData,
	live: LiveData,
	platforms: ReadonlyArray<string>,
): boolean =>
	hasOwnData(connect, live) ||
	// A provider unpicked on the stack step keeps its entry for the visit: only picked ones count.
	Arr.some(platforms, (platform) => connect.connected[platform] === true)

/** Polls between two reads of the services behind traces that are not the org's own yet. */
const OWN_SERVICES_EVERY = 6

/**
 * Traces arrive and whose they are is not known: the services behind them are read. At once the first
 * time, then every `OWN_SERVICES_EVERY` polls, so a test trace left on screen is not a warehouse read per poll.
 */
export const needsOwnServices = (
	connect: ConnectData,
	live: LiveData,
	platforms: ReadonlyArray<string>,
): boolean =>
	isTracing(connect) &&
	!hasConnectArrived(connect, live, platforms) &&
	// Only the first read skips the interval: one in flight or failed waits its turn like any other.
	(AsyncData.isIdle(live) || Num.remainder(connect.polls, OWN_SERVICES_EVERY) === 0)

/** Polls a first read may take before the step stops waiting on it (about ten seconds). */
const PENDING_POLLS = 3

/**
 * The first reads are still out (presence, then the services behind traces): nothing is known yet,
 * so the step offers no way around it. It stops waiting after `PENDING_POLLS`, so a read that never
 * settles cannot hold the step.
 */
export const isConnectPending = (connect: ConnectData, live: LiveData): boolean =>
	connect.polls < PENDING_POLLS &&
	((Option.isNone(AsyncData.getData(connect.presence)) && !AsyncData.isFailure(connect.presence)) ||
		(isTracing(connect) && Option.isNone(AsyncData.getData(live)) && !AsyncData.isFailure(live)))

export const QuickStartModel = Schema.Struct({
	/** `null` until the saved progress is read. */
	state: Schema.NullOr(QuickStartState),
	saveEntry: SaveEntry,
	trial: TrialStart,
	region: RegionChoice,
	/** The stack step's language search; not saved, it starts empty each visit. */
	languageQuery: Schema.String,
	/** Back from Stripe, and the plan has not been seen yet: the plan step's cards wait on the sync. */
	isCheckoutReturn: Schema.Boolean,
	connect: ConnectData,
	setupEmail: SetupEmail,
	/** The live step's Add a card spins; kept while the page leaves for the checkout. */
	isAddingCard: Schema.Boolean,
	/** The end of a trial that ran out while the page was open: its "$0 today" no longer holds. */
	endedTrialAt: Schema.NullOr(Schema.Finite),
	/** The live step's findings from the org's last 24 hours, read when it shows. */
	live: LiveData.schema,
	/** The team step's workspace and invitations, read when the step shows. */
	team: Team,
	/** The connect drawer's flow, kept while it animates out and after; `null` before one is picked. */
	drawer: Schema.NullOr(ConnectDrawer),
})
export type QuickStartModel = typeof QuickStartModel.Type

/**
 * The trial is starting (or about to): a new org past its region, with no plan, not back from Stripe.
 * No screen asks for it; the plan cards show only once this gave up.
 */
export const isTrialStarting = (model: QuickStartModel, props: QuickStartProps): boolean =>
	model.state !== null &&
	model.trial !== "Cards" &&
	!model.isCheckoutReturn &&
	!props.needsRegion &&
	props.hasPlan === false &&
	props.offer === "Trial"

/** Back from the live step's checkout while the customer still reads as the trial: the sync is out. */
export const isConfirmingCard = (model: QuickStartModel, props: QuickStartProps): boolean =>
	model.isCheckoutReturn && props.trialEndsAt !== null

/** The running trial the card offer is for, or `null` when there is none to offer it on. */
export const offeredTrialEnd = (model: QuickStartModel, props: QuickStartProps): number | null =>
	props.canManageBilling && props.trialEndsAt !== model.endedTrialAt ? props.trialEndsAt : null

export const isMigratingOf = (state: QuickStartState, props: QuickStartProps): boolean =>
	props.hasMigrations && state.isMigrating === true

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
