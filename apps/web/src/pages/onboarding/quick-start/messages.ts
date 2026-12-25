/** `/quick-start`'s Model, messages and the requests that answer them (progress, region, the step flow). */
import { Command, type Query, UiSchema } from "effect/ui"
import { STARTUP_PLAN_ID, TRIAL_PLAN_ID } from "@maple/domain/billing"
import { AttachRequest, ChooseOrganizationRegionRequest } from "@maple/domain/http"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { trackProduct } from "../../../data/analytics"
import { STACK_LANGUAGE_IDS, STACK_PLATFORM_IDS } from "../model/onboarding-stack"
import {
	QuickStartState,
	readQuickStartState,
	StepIdSchema,
	writeQuickStartState,
} from "../model/quick-start-state"
import {
	buildCheckoutSuccessUrl,
	CHECKOUT_CONFIRM_POLL_MS,
	CHECKOUT_CONFIRM_TIMEOUT_MS,
} from "../../../kit/billing/checkout-return"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { loadTeam, runTeamOperation } from "../model/quick-start-team"
import { LoadFailure, settleTo } from "@maple/views/data/load-failure"
import { displayError } from "@maple/web-data/lib/error-messages"
import { SignalPresences } from "@maple/views/data/signal-presence"
import { loadSignalPresences } from "../../../kit/signal-presence"
import { loadConnected, sendTestTrace } from "../model/quick-start-connect"
import { pendingOAuthPlatform } from "./oauth-return"
import { LiveFindings, readLiveFindings } from "../model/quick-start-live"
import { clerkTry, currentClerkOrganization } from "../../../platform/clerk"
import { currentRegion, regionAppUrl } from "../../../platform/region"
import { QuickStartTag, SetupKeysTag } from "../../../queries/overview"
import type { Resources } from "../../../platform/resources"

/** A request on the app's `Resources` (API clients, HTTP), captured when its layer is built. */
const onResources = <Args, A>(run: (args: Args) => Effect.Effect<A, never, Resources | Query.Cache>) =>
	Effect.map(
		Effect.context<Resources>(),
		(context) => (args: Args) => run(args).pipe(Effect.provideContext(context)),
	)

/** The region step: the picked card, the save in flight, and the API's refusal. */
export const RegionChoice = Schema.Struct({
	selected: MapleRegion,
	isSaving: Schema.Boolean,
	errorMessage: Schema.NullOr(Schema.String),
})
export type RegionChoice = typeof RegionChoice.Type

/**
 * The saved progress: being read, read before the root knew whether there is a plan (not yet checked
 * for finished), or entered against a known plan.
 */
export const SaveEntry = Schema.Literals(["Reading", "AwaitingPlan", "Entered"])
export type SaveEntry = typeof SaveEntry.Type

/** A new org's trial starts on its own: not asked for yet, being started, or left to the plan cards. */
export const TrialStart = Schema.Literals(["Idle", "Starting", "Cards"])
export type TrialStart = typeof TrialStart.Type

export const Platform = Schema.Literals(STACK_PLATFORM_IDS)
export const Language = Schema.Literals(STACK_LANGUAGE_IDS)

/** Which setup snippet a copy took: the install command, or an instrument block. */
export const SetupSnippet = Schema.Literals(["install", "instrument"])
export type SetupSnippet = typeof SetupSnippet.Type

/** Where "Email me the setup" was pressed. */
export const SetupEmailSurface = Schema.Literals(["connect_step", "team_step"])
export type SetupEmailSurface = typeof SetupEmailSurface.Type

export const QuickStartMessage = UiSchema.TaggedEnum({
	LoadedQuickStartState: { state: QuickStartState },
	/** The root's `hasPlan` arrived: a save that loaded before it is settled now. */
	SettledPlan: { hasPlan: Schema.Boolean },
	/** A new org without a plan is here: its no-card trial starts without a click. */
	RequestedTrial: {},
	StartedTrial: {},
	/** The trial could not start on its own (no billing permission, already used): the cards take over. */
	RefusedTrial: {},
	/** The plan has not shown up in time: the cards take over. */
	ElapsedTrialWait: {},
	/** A step showed, for its funnel event. */
	ViewedStep: { step: Schema.String },
	ToggledLanguage: { language: Language },
	ToggledPlatform: { platform: Platform },
	ChangedLanguageQuery: { query: Schema.String },
	/** `skipsLive`: on the connect step of someone whose migration is started. */
	ClickedContinue: { step: StepIdSchema, skipsLive: Schema.optionalKey(Schema.Boolean) },
	ClickedBack: { to: StepIdSchema },
	/** "I'll do this later" on the connect step, with nothing arriving yet. */
	ClickedDeferConnect: {},
	/** The connect step's switch: move over from the current tools too. */
	ToggledMigrating: {},
	PickedRegion: { region: MapleRegion },
	ClickedRegionContinue: {},
	SucceededChooseRegion: { region: MapleRegion },
	FailedChooseRegion: { message: Schema.String },
	CompletedReloadOrganization: {},
	/** Back from Stripe with the plan already synced, before the plan step showed. */
	SawPlanUnwaited: {},
	/** The connect and live steps' poll: presence and the picked providers, read again. */
	ElapsedConnectPoll: {},
	LoadedPresence: { result: Schema.Result(SignalPresences, LoadFailure) },
	LoadedConnected: { connected: Schema.Record(Schema.String, Schema.Boolean) },
	/** Try again on an ingest key that failed to load. */
	ClickedRetryKeys: {},
	ClickedSendTestTrace: { apiKey: Schema.String },
	SucceededSendTestTrace: {},
	FailedSendTestTrace: { message: Schema.String },
	ToggledByHand: {},
	PickedSetupTab: { value: Schema.String },
	PickedPackageTab: { value: Schema.String },
	PickedFramework: { framework: Schema.String },
	/** A setup snippet's copy button wrote the clipboard. */
	CopiedSnippet: { snippet: SetupSnippet },
	/** The phone note's Copy link wrote the clipboard. */
	CopiedSetupLink: {},
	ClickedEmailSetup: { surface: SetupEmailSurface },
	SucceededEmailSetup: { surface: SetupEmailSurface },
	FailedEmailSetup: { message: Schema.String },
	/** The live step showed, or a signal arrived while it shows: its findings are read again. */
	RequestedLiveFindings: {},
	LoadedLiveFindings: { result: Schema.Result(LiveFindings, LoadFailure) },
	/** A picked platform's Set up: its connect flow opens in the drawer. */
	ClickedSetUp: { platform: Platform },
	/** An OAuth return is waiting in this tab: the drawer opens on its provider to finish it. */
	FoundOAuthReturn: { platform: Platform },
	/** The drawer's close (button, Escape, backdrop): the picked providers are read again. */
	ClosedConnectDrawer: {},
	/** The flow `instance` was left (its first step's Back, Done): the sheet closes and the flow ends. */
	ExitedConnectFlow: { instance: Schema.Finite },
	/** The flow `instance` made a push source: its row reads Connected, its token stays on the flow. */
	CreatedInConnectFlow: { instance: Schema.Finite },
	/** The flow `instance` connected its integration: its row reads Connected. */
	ConnectedInConnectFlow: { instance: Schema.Finite },
	/** The live step's Add a card: a checkout that first charges when the trial would have ended. */
	ClickedAddCard: {},
	/** `null`: a card was already on file, so there is no checkout to open. */
	SucceededCardCheckout: { url: Schema.NullOr(Schema.String) },
	FailedCardCheckout: { message: Schema.String },
	/** The browser's Back from the checkout showed this page again as it was left. */
	RestoredPage: {},
	/** Back from the checkout, the customer is read again until the card's plan shows. */
	ElapsedCardPoll: {},
	ElapsedCardWait: {},
	/** The trial ending at `endsAt` ran out while the page was open. */
	EndedTrial: { endsAt: Schema.Finite },
	/** The team step showed: its workspace and invitations are read. */
	RequestedTeam: {},
	LoadedTeam: { name: Schema.String, canManage: Schema.Boolean, invitations: Schema.Array(Schema.String) },
	ChangedTeammateEmail: { value: Schema.String },
	SubmittedInvite: {},
	SucceededInvite: { email: Schema.String },
	FailedInvite: { message: Schema.String },
	/** A request that answers with nothing to fold (a save, a tracked event, a page leaving). */
	Completed: {},
})
export type QuickStartMessage = typeof QuickStartMessage.Type

/** Try again: the ingest keys are read afresh. */
export class RefreshSetupKeys extends Command.Service<RefreshSetupKeys>()("onboarding/RefreshSetupKeys", {
	invalidates: () => [SetupKeysTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The saved progress for `key`, or the defaults. */
export class LoadQuickStartState extends Command.Service<LoadQuickStartState>()(
	"onboarding/LoadQuickStartState",
	{ args: { key: Schema.String }, success: QuickStartMessage },
) {
	static readonly layer = this.toLayer(({ key }) =>
		Effect.map(readQuickStartState(key), (state) => QuickStartMessage.LoadedQuickStartState({ state })),
	)
}

export class SaveQuickStartState extends Command.Service<SaveQuickStartState>()(
	"onboarding/SaveQuickStartState",
	{
		args: { key: Schema.String, state: QuickStartState },
		success: QuickStartMessage,
		invalidates: () => [QuickStartTag],
	},
) {
	static readonly layer = this.toLayer(({ key, state }) =>
		writeQuickStartState(key, state).pipe(Effect.as(QuickStartMessage.Completed())),
	)
}

/** Attaches the no-card trial. An org already on it gets the same answer, so a second tab is safe. */
export class StartTrial extends Command.Service<StartTrial>()("onboarding/StartTrial", {
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				Effect.sync(() => buildCheckoutSuccessUrl(window.location.href)).pipe(
					Effect.flatMap((successUrl) =>
						client.billing.attach({
							payload: new AttachRequest({ planId: TRIAL_PLAN_ID, successUrl }),
						}),
					),
					Effect.match({
						// A checkout link means a card is wanted after all: that stays the person's click.
						onSuccess: (result) =>
							result.paymentUrl == null
								? QuickStartMessage.StartedTrial()
								: QuickStartMessage.RefusedTrial(),
						onFailure: () => QuickStartMessage.RefusedTrial(),
					}),
				),
		),
	)
}

/** The paid plan over the running trial: its days carry over, so nothing is due at checkout. */
export class StartCardCheckout extends Command.Service<StartCardCheckout>()("onboarding/StartCardCheckout", {
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				Effect.sync(() => buildCheckoutSuccessUrl(window.location.href)).pipe(
					Effect.flatMap((successUrl) =>
						client.billing.attach({
							payload: new AttachRequest({ planId: STARTUP_PLAN_ID, successUrl }),
						}),
					),
					Effect.match({
						onSuccess: (result) =>
							QuickStartMessage.SucceededCardCheckout({ url: result.paymentUrl ?? null }),
						onFailure: (error) =>
							QuickStartMessage.FailedCardCheckout({ message: displayError(error).message }),
					}),
				),
		),
	)
}

/** The reads after a paid checkout, until the sync is given up on. */
export const cardReturnTicks: Stream.Stream<QuickStartMessage> = Stream.tick(
	Duration.millis(CHECKOUT_CONFIRM_POLL_MS),
).pipe(
	Stream.map(() => QuickStartMessage.ElapsedCardPoll()),
	Stream.interruptWhen(Effect.sleep(Duration.millis(CHECKOUT_CONFIRM_TIMEOUT_MS))),
	Stream.concat(Stream.make(QuickStartMessage.ElapsedCardWait())),
)

/** Says once that the trial ended. The clock is read each minute, as a sleeping laptop pauses a timer. */
export const trialEnd = (endsAt: number): Stream.Stream<QuickStartMessage> =>
	Stream.tick(Duration.minutes(1)).pipe(
		Stream.mapEffect(() => Clock.currentTimeMillis),
		Stream.filter((nowMs) => nowMs >= endsAt),
		Stream.take(1),
		Stream.map(() => QuickStartMessage.EndedTrial({ endsAt })),
	)

/** A page brought back by the browser's Back, with its state as it was left. */
export const pageRestores: Stream.Stream<QuickStartMessage> = Stream.suspend(() =>
	Stream.fromEventListener<PageTransitionEvent>(window, "pageshow"),
).pipe(
	Stream.filter((event) => event.persisted),
	Stream.map(() => QuickStartMessage.RestoredPage()),
)

/** How long the trial may take to start and reach the customer read. */
export const WaitForTrial = Command.make("onboarding/WaitForTrial", {}, () =>
	Effect.sleep(Duration.seconds(15)).pipe(Effect.as(QuickStartMessage.ElapsedTrialWait())),
)

/** A step's view, so the funnel shows where people stop and not only what they finish. */
export class TrackStepViewed extends Command.Service<TrackStepViewed>()("onboarding/TrackStepViewed", {
	args: { step: Schema.String },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(({ step }) =>
		trackProduct("onboarding_step_viewed", { step }).pipe(Effect.as(QuickStartMessage.Completed())),
	)
}

/** `completeStep(id)`'s funnel event, sent once per Continue. */
export class TrackStepCompleted extends Command.Service<TrackStepCompleted>()(
	"onboarding/TrackStepCompleted",
	{ args: { step: Schema.String }, success: QuickStartMessage },
) {
	static readonly layer = this.toLayer(({ step }) =>
		trackProduct("onboarding_step_completed", { step }).pipe(Effect.as(QuickStartMessage.Completed())),
	)
}

/** What someone did on the connect step short of finishing it: a deferral, a tab, a copy, the test trace. */
export class TrackConnectEvent extends Command.Service<TrackConnectEvent>()("onboarding/TrackConnectEvent", {
	args: {
		event: Schema.Literals([
			"onboarding_step_deferred",
			"onboarding_setup_tab_picked",
			"onboarding_snippet_copied",
			"onboarding_test_trace_sent",
			"onboarding_setup_link_copied",
			"onboarding_setup_emailed",
		]),
		props: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
	},
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(({ event, props }) =>
		trackProduct(event, props).pipe(Effect.as(QuickStartMessage.Completed())),
	)
}

/** The agent prompt and the setup link, to the person's own verified address. */
export class SendSetupEmail extends Command.Service<SendSetupEmail>()("onboarding/SendSetupEmail", {
	args: { surface: SetupEmailSurface },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ surface }) =>
					client.setupEmail.send().pipe(
						Effect.match({
							onSuccess: () => QuickStartMessage.SucceededEmailSetup({ surface }),
							onFailure: (error) =>
								QuickStartMessage.FailedEmailSetup({ message: displayError(error).message }),
						}),
					),
		),
	)
}

/** `organizationRegion.choose`: answers with the region stored, which another admin may have set first. */
export class ChooseRegion extends Command.Service<ChooseRegion>()("onboarding/ChooseRegion", {
	args: { region: MapleRegion },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ region }) =>
				client.organizationRegion
					.choose({ payload: new ChooseOrganizationRegionRequest({ region }) })
					.pipe(
						Effect.map((result) =>
							QuickStartMessage.SucceededChooseRegion({ region: result.region }),
						),
						Effect.catch((error) =>
							Effect.succeed(
								QuickStartMessage.FailedChooseRegion({
									message: displayError(error).message,
								}),
							),
						),
					)
		}),
	)
}

/**
 * Another region continues onboarding on its own dashboard (the request stays pending as the page
 * leaves); this one reloads the org, and the step closes once Clerk hands back the region.
 */
export class FollowChosenRegion extends Command.Service<FollowChosenRegion>()(
	"onboarding/FollowChosenRegion",
	{ args: { region: MapleRegion }, success: QuickStartMessage },
) {
	static readonly layer = this.toLayer(({ region }) =>
		region === currentRegion
			? currentClerkOrganization.pipe(
					Effect.flatMap((organization) => clerkTry("", () => organization.reload())),
					Effect.catch((error) =>
						Effect.logWarning("Couldn't reload Clerk organization after choosing region").pipe(
							Effect.annotateLogs({ region, error: error.message }),
						),
					),
					Effect.as(QuickStartMessage.CompletedReloadOrganization()),
				)
			: Effect.sync(() => window.location.assign(`${regionAppUrl(region)}/quick-start`)).pipe(
					Effect.as(QuickStartMessage.Completed()),
				),
	)
}

/** What has reached the org so far (traces, logs, metrics, sessions). */
export class LoadConnectPresence extends Command.Service<LoadConnectPresence>()(
	"onboarding/LoadConnectPresence",
	{ args: { orgId: Schema.String }, success: QuickStartMessage },
) {
	static readonly layer = this.toLayer(
		onResources(({ orgId }) =>
			Effect.map(loadSignalPresences(orgId), (result) => QuickStartMessage.LoadedPresence({ result })),
		),
	)
}

/**
 * Each picked platform's `connected`, read fresh: its integration status where it has one, or any
 * source of its platform. A read that fails is left out.
 */
export class LoadConnected extends Command.Service<LoadConnected>()("onboarding/LoadConnected", {
	args: { orgId: Schema.String, platforms: Schema.Array(Platform) },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		onResources(({ orgId, platforms }) =>
			Effect.map(loadConnected(orgId, platforms), ({ connected }) =>
				QuickStartMessage.LoadedConnected({ connected }),
			),
		),
	)
}

/** One server span posted with the org's key, before any app is wired up. */
export class SendTestTrace extends Command.Service<SendTestTrace>()("onboarding/SendTestTrace", {
	args: { apiKey: Schema.String },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		onResources(({ apiKey }) =>
			Effect.map(sendTestTrace(apiKey), (sent) =>
				sent._tag === "FailedSendTestTrace"
					? QuickStartMessage.FailedSendTestTrace({ message: sent.message })
					: QuickStartMessage.SucceededSendTestTrace(),
			),
		),
	)
}

/** The live step's findings: the busiest service facts of the org's last 24 hours. */
export class LoadLiveFindings extends Command.Service<LoadLiveFindings>()("onboarding/LoadLiveFindings", {
	args: { timeZone: Schema.String },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(
		onResources(({ timeZone }) =>
			readLiveFindings(timeZone).pipe(
				settleTo((result) => QuickStartMessage.LoadedLiveFindings({ result })),
			),
		),
	)
}

/** The org's name and, for an admin, its pending invitations. */
export class LoadTeam extends Command.Service<LoadTeam>()("onboarding/LoadTeam", {
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.map(loadTeam, ({ name, canManage, invitations }) =>
			QuickStartMessage.LoadedTeam({ name, canManage, invitations }),
		),
	)
}

/** An invitation to join the active organization as a member. */
export class InviteTeammate extends Command.Service<InviteTeammate>()("onboarding/InviteTeammate", {
	args: { email: Schema.String },
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(({ email }) =>
		Effect.map(runTeamOperation("invite", email), (result) =>
			result._tag === "FailedTeamOperation"
				? QuickStartMessage.FailedInvite({ message: result.message })
				: QuickStartMessage.SucceededInvite({ email }),
		),
	)
}

/** A sent invitation is the `member_invited` product event; onboarding invites members only. */
export class TrackMemberInvited extends Command.Service<TrackMemberInvited>()(
	"onboarding/TrackMemberInvited",
	{ success: QuickStartMessage },
) {
	static readonly layer = this.toLayer(() =>
		trackProduct("member_invited", { role: "org:member" }).pipe(Effect.as(QuickStartMessage.Completed())),
	)
}

/** A provider's return that landed on `/quick-start` (its popup, or a redirect back). */
export class PeekOAuthReturn extends Command.Service<PeekOAuthReturn>()("onboarding/PeekOAuthReturn", {
	success: QuickStartMessage,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.map(pendingOAuthPlatform, (maybePlatform) =>
			Option.match(maybePlatform, {
				onNone: () => QuickStartMessage.Completed(),
				onSome: (platform) => QuickStartMessage.FoundOAuthReturn({ platform }),
			}),
		),
	)
}
