// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The code audit tabs' model, messages and writes (Effect UI), as `page/security/tabs/model`. */
import type * as Policy from "@maple/domain/policy"
import { SecurityAuditRun, SecurityAuditSettings, SecurityAuditTarget } from "@maple/domain/http"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import { SeverityBucket } from "../../../../page/security/kit/findings"
import { startRun } from "../../../../page/security/kit/api"
import { MapleAiClient } from "../../../../platform/api-clients"
import { SecurityFindingStatusTab } from "../../../../route/search"
import {
	SecurityFindingsTag,
	SecurityRunsTag,
	SecuritySettingsTag,
	SecurityTargetsTag,
} from "../../../queries/security-code"
import type { TabsData } from "./derive"

export const Tab = Schema.Literals(["overview", "findings", "runs"])
export type Tab = typeof Tab.Type

export const TabsModel = Schema.Struct({
	/** The clock the relative times and this month's spend read; the subscription moves it. */
	nowMs: Schema.Finite,
	startingTargetId: Schema.NullOr(SecurityAuditTargetId),
	isAddTargetOpen: Schema.Boolean,
	isSpendOpen: Schema.Boolean,
	/** Bumped on each open, so a dialog mounts afresh from the org's settings. */
	dialogGeneration: Schema.Finite,
	searchDraft: Schema.String,
	/** Bumped per keystroke; only the last one's debounce commits the search to the URL. */
	searchGeneration: Schema.Finite,
	/** Severity sections folded to their header. */
	collapsed: Schema.Array(SeverityBucket),
	/** The runs live when the page last looked: one that finishes refreshes its target's findings. */
	liveRunIds: Schema.Array(SecurityAuditRunId),
})
export type TabsModel = typeof TabsModel.Type

export const TabsMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Finite },
	TickedPoll: {},
	/** The set of live runs changed: one that left it finished. */
	SawLiveRuns: { runIds: Schema.Array(SecurityAuditRunId) },
	/** The URL's search changed from outside the box (Back, a link): the box follows it. */
	ChangedRouteQuery: { q: Schema.String },
	/** "Show rejected" turned on in the URL: the disproved section unfolds. */
	ChangedRouteRejected: { rejected: Schema.Boolean },
	ClickedRetry: {},
	ClickedAddTarget: {},
	ClosedAddTarget: {},
	AddedTarget: { target: SecurityAuditTarget, run: Schema.NullOr(SecurityAuditRun) },
	AddedTargetWithoutRun: { target: SecurityAuditTarget, failure: LoadFailure },
	ClickedSpendAndModels: {},
	ClosedSpend: {},
	SavedSpend: { settings: SecurityAuditSettings },
	ClickedStartRun: { targetId: SecurityAuditTargetId },
	SucceededStartRun: { run: SecurityAuditRun },
	FailedStartRun: { failure: LoadFailure },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Finite },
	PickedStatus: { status: SecurityFindingStatusTab },
	PickedTarget: { value: Schema.String },
	PickedRunsTarget: { value: Schema.String },
	ToggledShowRejected: {},
	ClickedClearFilters: {},
	PickedSeverity: { bucket: Schema.NullOr(SeverityBucket) },
	ToggledSection: { bucket: SeverityBucket },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type TabsMessage = typeof TabsMessage.Type

/** What every tab's view reads: the queries' answers, the page's own state and the viewer. */
export type TabsView = Readonly<{
	data: TabsData
	model: TabsModel
	grants: ReadonlyArray<Policy.Permission>
	timeZone: string
}>

/** Try again: every read the tabs show goes again. */
export class RetryTabs extends Command.Service<RetryTabs>()("securityCode/Retry", {
	invalidates: () => [SecurityTargetsTag, SecurityRunsTag, SecuritySettingsTag, SecurityFindingsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A run is live: the run lists and this month's spend read again. */
export class PollRuns extends Command.Service<PollRuns>()("securityCode/PollRuns", {
	invalidates: () => [SecurityRunsTag, SecuritySettingsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A run finished: its findings and latest run changed. */
export class RefreshFinished extends Command.Service<RefreshFinished>()("securityCode/RefreshFinished", {
	invalidates: () => [SecurityFindingsTag, SecurityRunsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Starts a run on a target; the runs and the spend read again. */
export class StartSecurityRun extends Command.Service<StartSecurityRun>()("securityCode/StartRun", {
	args: { targetId: SecurityAuditTargetId },
	success: SecurityAuditRun,
	error: LoadFailure,
	invalidates: () => [SecurityTargetsTag, SecurityRunsTag, SecuritySettingsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleAiClient,
			(client) =>
				({ targetId }) =>
					Effect.flatMap(startRun(targetId), (result) => Effect.fromResult(result)).pipe(
						Effect.provideService(MapleAiClient, client),
					),
		),
	)
}

export const ReadSecurityClock = Command.make("securityCode/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => TabsMessage.ReadClock({ nowMs })),
)

/** The search box's debounce, as the errors hub's; a newer keystroke bumps the generation. */
export const WaitSecuritySearchDebounce = Command.make(
	"securityCode/SearchDebounce",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), TabsMessage.ElapsedSearchDebounce({ generation })),
)
