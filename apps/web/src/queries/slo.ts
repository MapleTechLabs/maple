// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An SLO's status and hourly history, beside `RetrieveSlo` in `alerts.ts`. */
import { SloId } from "@maple/domain"
import { V2SloHistory, V2SloStatus } from "@maple/domain/http/v2"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { sloHistory, sloStatus } from "../pages/alerts/model/shared/slo-commands"
import { SlosTag } from "./alerts"

/** An SLO's status read; its Try again reads it alone. */
export const SloStatusTag = Query.Tag("sloStatus")
/** An SLO's history read; its Try again reads it alone. */
export const SloHistoryTag = Query.Tag("sloHistory")

/** The SLI, budget and burn rates over the SLO's window now. */
export class RetrieveSloStatus extends Query.Service<RetrieveSloStatus>()("maple/RetrieveSloStatus", {
	args: { orgId: Schema.String, sloId: SloId },
	success: V2SloStatus,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SlosTag, SloStatusTag],
}) {
	static readonly layer = this.toLayer(({ sloId }) => sloStatus(sloId))
}

/** The SLI and budget left, hour by hour over the window. */
export class RetrieveSloHistory extends Query.Service<RetrieveSloHistory>()("maple/RetrieveSloHistory", {
	args: { orgId: Schema.String, sloId: SloId },
	success: V2SloHistory,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SlosTag, SloHistoryTag],
}) {
	static readonly layer = this.toLayer(({ sloId }) => sloHistory(sloId))
}

/** Reads the SLO, its status and its history again (the page's Try again). */
export class RefreshSlo extends Command.Service<RefreshSlo>()("slos/Refresh", {
	invalidates: () => [SlosTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the SLO's status again. */
export class RefreshSloStatus extends Command.Service<RefreshSloStatus>()("slos/RefreshStatus", {
	invalidates: () => [SloStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the SLO's history again. */
export class RefreshSloHistory extends Command.Service<RefreshSloHistory>()("slos/RefreshHistory", {
	invalidates: () => [SloHistoryTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
