// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/quick-start`'s props and Model, and the progress rules its update follows. */
import { Array as Arr, Record as Rec, Schema } from "effect"
import {
	isQuickStartFinished,
	QuickStartState,
	reopenedForPlan,
	resolveQuickStartStep,
	storageKeyOf,
} from "../../../model/onboarding/quick-start-state"
import { Option } from "effect"
import { presenceOf, SignalPresenceData } from "@maple/views/data/signal-presence"
import * as AsyncData from "@maple/views/data/async-data"
import { TestTrace } from "../../../model/onboarding/quick-start-connect"
import { LiveData } from "../../../model/onboarding/quick-start-live"
import { Team } from "../../../model/onboarding/quick-start-team"
import { Offer } from "../pricing/messages"
import { Platform, RegionChoice, SaveEntry } from "./messages"
import type { ScreenStep } from "./Shell"
import type { StackPlatform } from "../../../model/onboarding/onboarding-stack"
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
	/** Opened with `?checkout=complete`. */
	isCheckoutReturn: Schema.Boolean,
	/** The org's name, or "Your team" without one. */
	orgName: Schema.String,
	timeZone: Schema.String,
	/** Where the last step sends them (`redirect_url`, else home). */
	redirectUrl: Schema.optional(Schema.String),
	/** The active org's page context, for the drawer's connect flow; `null` keeps the drawer shut. */
	connectContext: Schema.NullOr(NativePageContext),
})
export type QuickStartProps = typeof QuickStartProps.Type

/** The ingest keys as the connect step reads them: still out, read, or not readable. */
export const ConnectKeys = Schema.Union([
	Schema.TaggedStruct("Pending", {}),
	/** `privateKey` is null for a member: they read the public key only, which sends from servers too. */
	Schema.TaggedStruct("Ready", { privateKey: Schema.NullOr(Schema.String), publicKey: Schema.String }),
	Schema.TaggedStruct("Failed", {}),
])

/** The connect and live steps' state: the test trace, what is arriving, which providers are connected. */
export const ConnectData = Schema.Struct({
	testTrace: TestTrace,
	/** When this visit's test trace was sent: traces count as the app's own only once they outlast it. */
	testSentAtMs: Schema.NullOr(Schema.Finite),
	presence: SignalPresenceData.schema,
	/** Connected stays connected for the visit: a list read before a fresh create cannot untick it. */
	connected: Schema.Record(Schema.String, Schema.Boolean),
	setupTab: Schema.String,
	packageTab: Schema.String,
})
export type ConnectData = typeof ConnectData.Type

export const initialConnect: ConnectData = {
	testTrace: { _tag: "Idle" },
	testSentAtMs: null,
	presence: AsyncData.Idle(),
	connected: {},
	setupTab: "agent",
	packageTab: "npm",
}

/** How long after the test trace a trace still reads as the test's own. */
const TEST_TRACE_GRACE_MS = 60_000

/**
 * The connect step has something to show: a signal arriving, or a picked provider connected. Traces
 * seen right after this visit's test trace are the test's own, so they do not count.
 */
export const hasConnectArrived = (connect: ConnectData): boolean => {
	const isPresent = (signal: "traces" | "logs" | "metrics" | "sessions") =>
		presenceOf(connect.presence, signal).status === "present"
	const tracesSeenMs = presenceOf(connect.presence, "traces").lastSeenMs
	const hasOwnTraces =
		isPresent("traces") &&
		(connect.testSentAtMs === null ||
			(tracesSeenMs !== null && tracesSeenMs > connect.testSentAtMs + TEST_TRACE_GRACE_MS))
	return (
		hasOwnTraces ||
		isPresent("logs") ||
		isPresent("metrics") ||
		isPresent("sessions") ||
		Arr.some(Rec.values(connect.connected), (isConnected) => isConnected)
	)
}

/** The first presence read is still out: nothing is known yet, so the step offers no way around it. */
export const isConnectPending = (connect: ConnectData): boolean =>
	Option.isNone(AsyncData.getData(connect.presence)) && !AsyncData.isFailure(connect.presence)

export const QuickStartModel = Schema.Struct({
	/** `null` until the saved progress is read. */
	state: Schema.NullOr(QuickStartState),
	saveEntry: SaveEntry,
	region: RegionChoice,
	/** The stack step's language search; not saved, it starts empty each visit. */
	languageQuery: Schema.String,
	/** Back from Stripe, and the plan has not been seen yet: the plan step's cards wait on the sync. */
	isCheckoutReturn: Schema.Boolean,
	connect: ConnectData,
	/** The live step's findings from the org's last 24 hours, read when it shows. */
	live: LiveData.schema,
	/** The team step's workspace and invitations, read when the step shows. */
	team: Team,
	/** The connect drawer's flow, kept while it animates out and after; `null` before one is picked. */
	drawer: Schema.NullOr(ConnectDrawer),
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
