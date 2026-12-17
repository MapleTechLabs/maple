// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Clock, Effect, Schema } from "effect"
import { Query } from "effect/ui"
import { AiSessionListItem } from "@maple/domain/http"
import { listAiSessions } from "@maple/web-data/warehouse/ai-sessions"
import { LoadFailure } from "@maple/views/data/load-failure"
import { HomeState, readHome } from "../data/overview-layout"
import { OverviewTag } from "./overview"
import { warehouseRead } from "./warehouse"

/** Local only. Read again on every entry, including a return to a parked page. */
export class ReadHome extends Query.Service<ReadHome>()("maple/ReadHome", {
	args: { key: Schema.String, visit: Schema.Number },
	success: Schema.Struct({ key: Schema.String, state: HomeState }),
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ key }) =>
		Effect.map(Clock.currentTimeMillis, (now) => ({ key, state: readHome(key, now) })),
	)
}

/** Keep the home preview bounded. These rows are not workspace-wide totals. */
export class RecentAgentSessions extends Query.Service<RecentAgentSessions>()("maple/OverviewAgentSessions", {
	args: { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String },
	success: Schema.Array(AiSessionListItem),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				listAiSessions({ data: { startTime, endTime, limit: 4, offset: 0 } }),
				(response) => response.data,
			),
		),
	)
}
