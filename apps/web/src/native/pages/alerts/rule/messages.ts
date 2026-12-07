// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule page's messages, and the writes and one-off reads that answer with them. */
import { AlertCheckDocument, AlertRuleId, IsoDateTimeString } from "@maple/domain/http"
import { V2AlertSilence, V2InvestigationCreateParams } from "@maple/domain/http/v2"
import { Command, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Clock, Effect, Schema } from "effect"
import { setRuleEnabled } from "../../../model/alerts/shared/commands"
import { AlertRulesSnapshotTag } from "../../../queries/alerts-snapshot"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { AlertRuleReadsTag, readChecksPage } from "../../../queries/alert-rule"
import { InvestigationsTag } from "../../../queries/alerts-core"

export const StateFilter = Schema.Literals(["all", "open", "resolved"])
export type StateFilter = typeof StateFilter.Type
export const CheckStatusFilter = Schema.Literals(["all", "breached", "healthy", "skipped", "error"])
export type CheckStatusFilter = typeof CheckStatusFilter.Type
export const SignalSource = Schema.Literals(["preview", "checks"])
export type SignalSource = typeof SignalSource.Type

const ChecksPage = Schema.Struct({
	checks: Schema.Array(AlertCheckDocument),
	nextCursor: Schema.NullOr(Schema.String),
})

export const RuleMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The resolved window moved (a new range, Reload): the checks panel starts over. */
	ChangedWindow: {},
	ClickedStateFilter: { filter: StateFilter },
	ClickedCheckStatusFilter: { filter: CheckStatusFilter },
	ClickedSignalSource: { source: SignalSource },
	ClickedRailBucket: { index: Schema.NullOr(Schema.Number) },
	CompletedFetchBucketChecks: {
		request: Schema.Number,
		checks: Schema.NullOr(Schema.Array(AlertCheckDocument)),
	},
	ClickedClearBucket: {},
	ClickedShowAllIncidents: {},
	ClickedLoadMoreChecks: {},
	CompletedLoadMoreChecks: { generation: Schema.Number, page: Schema.NullOr(ChecksPage) },
	/** The header says whether the panel is open (verdict-driven by default). */
	ClickedDiagnosisHeader: { isOpen: Schema.Boolean },
	ClickedShowAllStages: {},
	ClickedDiagnosisGroup: { groupKey: Schema.String },
	ClickedStage: { stageId: Schema.String, isOpen: Schema.Boolean },
	ClickedShowAllEvidence: { stageId: Schema.String },
	ClickedToggleEnabled: {},
	CompletedToggleEnabled: { failure: Schema.NullOr(LoadFailure) },
	ClickedOpenInvestigation: { incidentId: Schema.String },
	SucceededOpenInvestigation: { id: Schema.String },
	FailedOpenInvestigation: { failure: LoadFailure },
	/** A row menu's pick: `investigate` or `all`. */
	PickedIncidentAction: { incidentId: Schema.String, action: Schema.String },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedSilence: {},
	ClosedSilence: {},
	CreatedSilence: { silence: V2AlertSilence },
	FailedSilence: { message: Schema.String },
	GotChartMessage: { message: Chart.Message },
	/** The rules' sync stalled: ask the app to reconnect it. */
	ClickedReconnect: {},
	/** The org's alert flows could not be read: read them again. */
	ClickedRetryRoutingFlows: {},
})
export type RuleMessage = typeof RuleMessage.Type

export const ReadClock = Command.make("alertRule/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => RuleMessage.ReadClock({ nowMs })),
)

export const CompleteReloadSpin = Command.make(
	"alertRule/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), RuleMessage.CompletedReloadSpin({ version })),
)

/** Reload: the checks, preview and deliveries read again, a custom range's too. */
export class RefreshRule extends Command.Service<RefreshRule>()("alertRule/Refresh", {
	invalidates: () => [AlertRuleReadsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const RangeArgs = { ruleId: AlertRuleId, since: IsoDateTimeString, until: IsoDateTimeString }

/** One rail bucket's checks, bounded; the request number drops a stale answer. */
export class FetchBucketChecks extends Command.Service<FetchBucketChecks>()("alertRule/FetchBucketChecks", {
	args: { request: Schema.Number, ...RangeArgs },
	success: RuleMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ request, ruleId, since, until }) =>
					readChecksPage({ ruleId, since, until }).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (page) =>
								RuleMessage.CompletedFetchBucketChecks({ request, checks: page.checks }),
							onFailure: () =>
								RuleMessage.CompletedFetchBucketChecks({ request, checks: null }),
						}),
					),
		),
	)
}

/** The checks panel's next 100, of the picked status; the generation drops an older panel's. */
export class LoadMoreChecks extends Command.Service<LoadMoreChecks>()("alertRule/LoadMoreChecks", {
	args: { ...RangeArgs, cursor: Schema.String, status: CheckStatusFilter, generation: Schema.Number },
	success: RuleMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ ruleId, since, until, cursor, status, generation }) =>
					readChecksPage({
						ruleId,
						since,
						until,
						cursor,
						status: status === "all" ? undefined : status,
					}).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (page) => RuleMessage.CompletedLoadMoreChecks({ generation, page }),
							onFailure: () => RuleMessage.CompletedLoadMoreChecks({ generation, page: null }),
						}),
					),
		),
	)
}

/** Enables or disables the rule; the synced row shows the change. */
export class ToggleRuleEnabled extends Command.Service<ToggleRuleEnabled>()("alertRule/ToggleEnabled", {
	args: { ruleId: AlertRuleId, isEnabled: Schema.Boolean },
	success: RuleMessage,
	invalidates: () => [AlertRulesSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ ruleId, isEnabled }) =>
					setRuleEnabled(ruleId, isEnabled).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => RuleMessage.CompletedToggleEnabled({ failure: null }),
							onFailure: (failure) => RuleMessage.CompletedToggleEnabled({ failure }),
						}),
					),
		),
	)
}

/** Starts an investigation of one of the rule's incidents. */
export class OpenRuleInvestigation extends Command.Service<OpenRuleInvestigation>()(
	"alertRule/OpenInvestigation",
	{
		args: { payload: V2InvestigationCreateParams },
		success: RuleMessage,
		invalidates: () => [InvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ payload }) =>
					client.investigations.create({ payload }).pipe(
						Effect.match({
							onSuccess: (investigation) =>
								RuleMessage.SucceededOpenInvestigation({ id: String(investigation.id) }),
							onFailure: (failure) =>
								RuleMessage.FailedOpenInvestigation({ failure: toLoadFailure(failure) }),
						}),
					),
		),
	)
}
