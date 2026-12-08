// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The run page's model, messages and writes (Effect UI), as `page/security/run/model` and `command`. */
import {
	SECURITY_AUDIT_EVENTS_DEFAULT_LIMIT,
	SecurityAuditEvent,
	SecurityAuditEventsResponse,
	SecurityAuditRun,
} from "@maple/domain/http"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { ParsedMarkdown, parseMarkdownTexts } from "../../../model/kit/markdown"
import { SeverityBucket } from "../kit/findings"
import { cancelRun, listRunEvents, startRun } from "../kit/api"
import { MapleInternalApiClient, MapleSecurityAuditClient } from "../../../../platform/api-clients"
import {
	SecurityFindingsTag,
	SecurityRunLogTag,
	SecurityRunsTag,
	SecuritySettingsTag,
	SecurityTargetsTag,
} from "../../../queries/security-code"

export const EVENTS_PAGE = SECURITY_AUDIT_EVENTS_DEFAULT_LIMIT

export const UnitFilter = Schema.Literals([
	"all",
	"covered",
	"candidate",
	"in_progress",
	"planned",
	"blocked",
	"deferred",
	"not_applicable",
	"out_of_scope",
])
export type UnitFilter = typeof UnitFilter.Type

/** The events panel's chip: every event, only what went wrong, or only what concerns leads. */
export const EventFilter = Schema.Literals(["all", "problems", "leads"])
export type EventFilter = typeof EventFilter.Type

export const ReportDoc = Schema.Literals(["report", "findingsDetail", "needsValidation"])

const Gap = Schema.Struct({ cursor: SecurityAuditEvent, until: SecurityAuditEvent })

export const RunModel = Schema.Struct({
	nowMs: Schema.Finite,
	/** Every event read so far, newest first and once each: polled pages and older pages merge in. */
	eventLog: Schema.Array(SecurityAuditEvent),
	isLoadingOlder: Schema.Boolean,
	/** A polled page that did not reach the events held leaves a gap, read until it meets this. */
	gapUntil: Schema.NullOr(SecurityAuditEvent),
	/** Gaps found while an older page was in flight, each read once that one settles. */
	queuedGaps: Schema.Array(Gap),
	/** The event the older page in flight was asked to start before. */
	olderCursor: Schema.NullOr(SecurityAuditEvent),
	/** The last older page came back short: nothing is left before it. */
	hasMoreOlder: Schema.Boolean,
	/** The severity tile narrowing the list; null shows every section. */
	severity: Schema.NullOr(SeverityBucket),
	collapsed: Schema.Array(SeverityBucket),
	/** The finding open in the side sheet. */
	openFingerprint: Schema.NullOr(Schema.String),
	isFindingOpen: Schema.Boolean,
	/** Phases, totals, ledger and events: open while live, folded once the run finished. */
	isDetailsOpen: Schema.NullOr(Schema.Boolean),
	unitFilter: UnitFilter,
	eventFilter: EventFilter,
	isLedgerOpen: Schema.Boolean,
	busy: Schema.NullOr(Schema.Literals(["start", "cancel"])),
	isCancelOpen: Schema.Boolean,
	isReportOpen: Schema.Boolean,
	report: ReportDoc,
	/** Each report parsed once, as the chat parses replies: rejected markup renders as text. */
	parsedReports: Schema.Array(ParsedMarkdown),
	/** Whether the run was live when the page last looked; `null` before its first read. */
	wasLive: Schema.NullOr(Schema.Boolean),
})
export type RunModel = typeof RunModel.Type

export const RunMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Finite },
	TickedPoll: { nowMs: Schema.Finite },
	/** The newest page of events answered (on entry and on each poll). */
	ReceivedEventsPage: { events: Schema.Array(SecurityAuditEvent) },
	SucceededOlderEvents: { events: Schema.Array(SecurityAuditEvent) },
	FailedOlderEvents: { failure: LoadFailure },
	/** The run's liveness as last read: one that stops being live reads its results once more. */
	SawRunLive: { isLive: Schema.Boolean },
	ClickedRetry: {},
	ClickedLoadOlder: {},
	PickedSeverity: { bucket: Schema.NullOr(SeverityBucket) },
	ToggledSection: { bucket: SeverityBucket },
	ClickedFinding: { fingerprint: Schema.String },
	ClosedFinding: {},
	ToggledDetails: {},
	PickedUnitFilter: { filter: UnitFilter },
	PickedEventFilter: { filter: EventFilter },
	ToggledLedger: {},
	ClickedStartRun: {},
	SucceededStartRun: { run: SecurityAuditRun },
	FailedStartRun: { failure: LoadFailure },
	ClickedCancel: {},
	ClosedCancel: {},
	ClickedConfirmCancel: {},
	SucceededCancel: {},
	FailedCancel: { failure: LoadFailure },
	ClickedReport: { report: ReportDoc },
	CompletedParseReports: { parsed: Schema.Array(ParsedMarkdown) },
	ClosedReport: {},
})
export type RunMessage = typeof RunMessage.Type
const Msg = RunMessage

export const ReadRunClock = Command.make("securityRun/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** The three reports through the chat's markdown parse; a text it rejects stays plain text. */
export const ParseSecurityReports = Command.make(
	"securityRun/ParseReports",
	{ args: { texts: Schema.Array(Schema.String) } },
	({ texts }) => Effect.map(parseMarkdownTexts(texts), (parsed) => Msg.CompletedParseReports({ parsed })),
)

/** A live tick or Try again: the run, its events and ledger read again; with `findings`, its findings too. */
export class RefreshRun extends Command.Service<RefreshRun>()("securityRun/Refresh", {
	args: { findings: Schema.Boolean },
	invalidates: ({ findings }) =>
		findings
			? [SecurityRunsTag, SecurityRunLogTag, SecurityFindingsTag]
			: [SecurityRunsTag, SecurityRunLogTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** One page of events older than the cursor. */
export class FetchOlderEvents extends Command.Service<FetchOlderEvents>()("securityRun/FetchOlderEvents", {
	args: { runId: SecurityAuditRunId, beforeAt: Schema.Finite, beforeId: Schema.String },
	success: SecurityAuditEventsResponse,
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ runId, beforeAt, beforeId }) =>
					Effect.flatMap(
						listRunEvents(runId, { limit: EVENTS_PAGE, beforeAt, beforeId }),
						(result) => Effect.fromResult(result),
					).pipe(Effect.provideService(MapleInternalApiClient, client)),
		),
	)
}

/** Starts another run on the run's target. */
export class StartAnotherRun extends Command.Service<StartAnotherRun>()("securityRun/StartAnother", {
	args: { targetId: SecurityAuditTargetId },
	success: SecurityAuditRun,
	error: LoadFailure,
	invalidates: () => [SecurityTargetsTag, SecurityRunsTag, SecuritySettingsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			(client) =>
				({ targetId }) =>
					Effect.flatMap(startRun(targetId), (result) => Effect.fromResult(result)).pipe(
						Effect.provideService(MapleSecurityAuditClient, client),
					),
		),
	)
}

/** Stops a live run; the run, its events and ledger read again either way. */
export class CancelSecurityRun extends Command.Service<CancelSecurityRun>()("securityRun/Cancel", {
	args: { runId: SecurityAuditRunId },
	success: SecurityAuditRun,
	error: LoadFailure,
	invalidates: () => [SecurityRunsTag, SecurityRunLogTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			(client) =>
				({ runId }) =>
					Effect.flatMap(cancelRun(runId), (result) => Effect.fromResult(result)).pipe(
						Effect.provideService(MapleSecurityAuditClient, client),
					),
		),
	)
}
