/** The engineers' Overview messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { LoadChartRuntime, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Effect, Schema } from "effect"
import { currentWindow, TimeWindow } from "../../data/time-range"
import { trackProduct } from "../../data/analytics"
import { QuickStartState, writeQuickStartState } from "../onboarding/model/quick-start-state"
import { sendTestTrace } from "../onboarding/model/quick-start-connect"
import type { Resources } from "../../platform/resources"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import {
	OverviewFacetsTag,
	OverviewRead,
	OverviewReadTags,
	OverviewTag,
	QuickStartTag,
	writeFacetsHint,
} from "../../queries/overview"
import {
	Layout,
	SectionId,
	EditAction,
	CardSize,
	Idea,
	saveLayout,
	saveShown,
} from "../../data/overview-layout"
import { GithubStatus } from "../../queries/integrations"
import { ListCostBudgets } from "../../queries/cost"
import { CostDataTag, CostSourcesTag } from "../../queries/cost-page"
import { CodeReviewTag, PrReviewSettingsTag } from "../../queries/code-review"
import { OverviewSourcesTag } from "../../queries/infra-overview"
import { ANALYTICS_TAGS } from "../../queries/analytics"
import { DeploymentsTag } from "../../queries/deployments"
import { AnalystReadTags } from "../../queries/analyst-home"
import { FacetsHint, SetupServiceRow } from "./data"

export const OverviewMessage = UiSchema.TaggedEnum({
	// Every layout change saves at once: there is no edit mode to leave.
	EditedSection: { id: SectionId, action: EditAction },
	ResizedCard: { id: SectionId, size: CardSize },
	PickedCardView: { id: SectionId, view: Schema.String },
	UndidRemove: {},
	ExpiredUndo: { version: Schema.Number },
	StartedCardDrag: { id: SectionId },
	DraggedOverCard: { id: SectionId, after: Schema.Boolean },
	LeftCard: { id: SectionId },
	DroppedCard: { target: SectionId },
	EndedCardDrag: {},
	RestoredDefaults: {},
	RestoredSuggestions: {},
	ToggledSuggestions: {},
	ToggledExplanation: {},
	PreviewedIdea: { idea: Schema.NullOr(Idea) },
	/** What the open preview previews no longer applies, so it must not reopen by itself. */
	LostPreview: {},
	DismissedIdea: { idea: Idea },
	ChangedBudgetPercent: { percent: Schema.Number },
	StoredLayout: { ok: Schema.Boolean },
	CompletedLoadChartRuntime: {},
	FailedLoadChartRuntime: { reason: Schema.String },
	ResolvedThemeColors: { colors: ThemeColors },
	CompletedMountLinkedCursor: {},
	SelectedChartRange: { startMs: Schema.Number, endMs: Schema.Number },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	/** The facets read answered: the derived defaults are stored when they changed. */
	SettledFacets: {},
	/** The layout or a probe it ranks by answered: the visit's cards are reported once settled. */
	SettledHome: {},
	/** The probes ranked the suggested cards: they stay put this visit and open the next one. */
	RankedCards: {},
	CompletedSaveFacetsHint: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: { target: Schema.Literals(["Overview", "LogVolume", "Refinement"]) },
	/** The page strip's Try again: every failed read on the page, not just one card's. */
	ClickedRetryPage: {},
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: {},
	PickedEnvironment: { value: Schema.String },
	/** Back to a parked page: the window re-resolves against the clock and the open anomalies are asked again. */
	Revived: {},
	// The setup card.
	CompletedSaveSetupState: {},
	ClickedToggleSetup: {},
	ClickedDismissSetup: {},
	ClickedDismissCelebration: {},
	ClickedExploreTraces: {},
	ClickedFramework: { framework: Schema.String },
	ClickedRevealPrivateKey: {},
	PickedSetupTab: { value: Schema.String },
	PickedPackageTab: { value: Schema.String },
	ClickedSendTestTrace: { apiKey: Schema.String },
	SucceededSendTestTrace: {},
	FailedSendTestTrace: { message: Schema.String },
	/** A poll tick while the card waits for the first trace. */
	TickedSetupPoll: {},
	/** A setup read found these services; a later failed poll keeps them. */
	FoundSetupServices: { services: Schema.Array(SetupServiceRow) },
	/** A poll read the clock: the last hour up to now. */
	ResolvedSetupPollWindow: { window: TimeWindow },
})
export type OverviewMessage = typeof OverviewMessage.Type

/** Loads the chart library once; its answer is the page's. */
export const LoadOverviewChartRuntime = () =>
	LoadChartRuntime.make({}).pipe(
		Command.map((message) =>
			message._tag === "CompletedLoadChartRuntime"
				? OverviewMessage.CompletedLoadChartRuntime()
				: OverviewMessage.FailedLoadChartRuntime({ reason: message.reason }),
		),
	)

/** Written once facets resolve, and again when the derived hint changes. */
export const SaveFacetsHint = Command.make(
	"overview/SaveFacetsHint",
	{ args: { orgId: Schema.String, hint: FacetsHint } },
	({ orgId, hint }) => Effect.as(writeFacetsHint(orgId, hint), OverviewMessage.CompletedSaveFacetsHint()),
)

/** How long Reload shows its spinner. */
export const CompleteOverviewReloadSpin = Command.make(
	"overview/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), OverviewMessage.CompletedReloadSpin({ version })),
)

/** Reload: every read the window feeds asks again (the facets probe only when it failed, with `RetryOverviewReads`). */
export class RefreshOverview extends Command.Service<RefreshOverview>()("overview/Refresh", {
	invalidates: () => [
		OverviewTag,
		GithubStatus,
		ListCostBudgets,
		CostDataTag,
		CostSourcesTag,
		CodeReviewTag,
		PrReviewSettingsTag,
		OverviewSourcesTag,
		ANALYTICS_TAGS.summary,
		DeploymentsTag,
		AnalystReadTags.Errors,
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again: the failed reads, and the facets probe when it failed, ask again. */
export class RetryOverviewReads extends Command.Service<RetryOverviewReads>()("overview/Retry", {
	args: { reads: Schema.Array(OverviewRead), facets: Schema.Boolean },
	invalidates: ({ reads, facets }) => [
		...Arr.map(reads, (read) => OverviewReadTags[read]),
		...(facets ? [OverviewFacetsTag] : []),
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class SaveSetupState extends Command.Service<SaveSetupState>()("overview/SaveSetupState", {
	args: { storageKey: Schema.String, state: QuickStartState },
	success: OverviewMessage,
	invalidates: () => [QuickStartTag],
}) {
	static readonly layer = this.toLayer(({ storageKey, state }) =>
		Effect.as(writeQuickStartState(storageKey, state), OverviewMessage.CompletedSaveSetupState()),
	)
}

/** Re-resolves the last hour against the clock, so each poll sees what landed since entry. */
export const ResolveSetupPollWindow = Command.make(
	"overview/ResolveSetupPollWindow",
	{ args: { timeZone: Schema.String } },
	({ timeZone }) =>
		Effect.map(currentWindow({ preset: "1h", snap: false, timeZone }), (window) =>
			OverviewMessage.ResolvedSetupPollWindow({ window }),
		),
)

export class SendOverviewTestTrace extends Command.Service<SendOverviewTestTrace>()(
	"overview/SendTestTrace",
	{ args: { apiKey: Schema.String }, success: OverviewMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<Resources>(),
			(context) =>
				({ apiKey }) =>
					Effect.map(sendTestTrace(apiKey), (sent) =>
						sent._tag === "FailedSendTestTrace"
							? OverviewMessage.FailedSendTestTrace({ message: sent.message })
							: OverviewMessage.SucceededSendTestTrace(),
					).pipe(
						Effect.catchDefect((defect) =>
							Effect.succeed(
								OverviewMessage.FailedSendTestTrace({
									message: displayError(defect).message,
								}),
							),
						),
						Effect.provideContext(context),
					),
		),
	)
}

/** How long a removed card's Undo stays in its place. */
export const ExpireUndo = Command.make(
	"overview/ExpireUndo",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep("10 seconds"), OverviewMessage.ExpiredUndo({ version })),
)

export const OverviewEvent = Schema.Literals([
	"overview_viewed",
	"overview_layout_changed",
	"overview_suggestion_used",
])
type OverviewEventProps = Readonly<Record<string, string | number | boolean>>

/** An Overview product event, handed to the session SDK. */
export class TrackOverview extends Command.Service<TrackOverview>()("overview/Track", {
	args: {
		event: OverviewEvent,
		props: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
	},
}) {
	static readonly layer = this.toLayer(({ event, props }) => trackProduct(event, props))
}

export const trackLayout = (props: OverviewEventProps) =>
	TrackOverview.make({ event: "overview_layout_changed", props })
export const trackSuggestion = (props: OverviewEventProps) =>
	TrackOverview.make({ event: "overview_suggestion_used", props })

export class SaveShown extends Command.Service<SaveShown>()("overview/SaveShown", {
	args: { key: Schema.String, shown: Schema.Array(SectionId) },
}) {
	static readonly layer = this.toLayer(({ key, shown }) => Effect.sync(() => saveShown(key, shown)))
}

export class SaveLayout extends Command.Service<SaveLayout>()("overview/SaveLayout", {
	args: { key: Schema.String, layout: Layout },
	success: OverviewMessage,
}) {
	static readonly layer = this.toLayer(({ key, layout }) =>
		Effect.sync(() => OverviewMessage.StoredLayout({ ok: saveLayout(key, layout) })),
	)
}
