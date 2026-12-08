// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Supabase pages' reads: project metrics and log issues in a window, and the advisors of the
 * first projects. The integration status is `SupabaseStatus` (`./integrations`), shared with the hub.
 */
import { SupabaseLogIssuesResponse } from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getSupabaseProjects } from "@maple/web-data/warehouse/supabase-infra"
import { getSupabaseLogIssues } from "@maple/web-data/warehouse/supabase-insights"
import { Effect, Schema } from "effect"
import { loadSupabaseFleetInsights } from "../pages/infra-integrations/model/supabase/data"
import { SupabaseFleetInsights, SupabaseProjectRow } from "../pages/infra-integrations/model/supabase/model"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** The project metrics; Try again and Reload invalidate it. */
export const SupabaseProjectsTag = Query.Tag("supabase/projects")
export const SupabaseIssuesTag = Query.Tag("supabase/issues")
export const SupabaseInsightsTag = Query.Tag("supabase/insights")

/** Reload and the waiting poll: the metrics, log issues and advisors read again. */
export class RefreshSupabase extends Command.Service<RefreshSupabase>()("supabase/Refresh", {
	invalidates: () => [SupabaseProjectsTag, SupabaseIssuesTag, SupabaseInsightsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** One panel's Try again: its read alone. */
export class RetrySupabaseIssues extends Command.Service<RetrySupabaseIssues>()("supabase/RetryIssues", {
	invalidates: () => [SupabaseIssuesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetrySupabaseInsights extends Command.Service<RetrySupabaseInsights>()(
	"supabase/RetryInsights",
	{ invalidates: () => [SupabaseInsightsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The status's Try again (and the waiting poll's re-read of it). */
export class RefreshSupabaseStatus extends Command.Service<RefreshSupabaseStatus>()(
	"supabase/RefreshStatus",
	{
		invalidates: () => [IntegrationStatusTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

export class ListSupabaseProjects extends Query.Service<ListSupabaseProjects>()(
	"maple/ListSupabaseProjects",
	{
		args: WindowFields,
		success: Schema.Array(SupabaseProjectRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseProjectsTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getSupabaseProjects({ data: { startTime, endTime } }),
				(response) => response.projects,
			),
		),
	)
}

/** Recurring WARN+ log messages: every project's, or one project's with a ref. */
export class ListSupabaseLogIssues extends Query.Service<ListSupabaseLogIssues>()(
	"maple/ListSupabaseLogIssues",
	{
		args: { ...WindowFields, projectRef: Schema.optional(Schema.String) },
		success: SupabaseLogIssuesResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseIssuesTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, projectRef }) =>
		warehouseRead(
			getSupabaseLogIssues({
				data: projectRef === undefined ? { startTime, endTime } : { startTime, endTime, projectRef },
			}),
		),
	)
}

/** The first projects' advisors, read concurrently; never fails (a failed project is in `failedRefs`). */
export class ReadSupabaseFleetInsights extends Query.Service<ReadSupabaseFleetInsights>()(
	"maple/ReadSupabaseFleetInsights",
	{
		args: { orgId: Schema.String, refs: Schema.Array(Schema.String) },
		success: SupabaseFleetInsights,
		error: LoadFailure,
		staleTime: "5 minutes",
		tags: [SupabaseInsightsTag],
	},
) {
	static readonly layer = this.toLayer(({ refs }) => loadSupabaseFleetInsights(refs))
}
