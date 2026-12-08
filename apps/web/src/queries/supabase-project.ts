// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One Supabase project's reads: its metrics, API traffic and busiest paths, the services calling it,
 * and its advisors. Its summary row and log issues are the list's reads (`./supabase`).
 */
import {
	SupabaseApiTopPathsResponse,
	SupabaseApiTrafficResponse,
	SupabaseProjectCallersResponse,
	SupabaseProjectInsights,
} from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getSupabaseProjectTimeseries } from "@maple/web-data/warehouse/supabase-infra"
import {
	getSupabaseApiTopPaths,
	getSupabaseApiTraffic,
	getSupabaseProjectCallers,
	getSupabaseProjectInsights,
} from "@maple/web-data/warehouse/supabase-insights"
import { Effect, Schema } from "effect"
import { SupabaseProjectTimeseriesRow } from "../pages/infra-integrations/model/supabase/model"
import { SupabaseInsightsTag, SupabaseIssuesTag, SupabaseProjectsTag } from "./supabase"
import { warehouseRead } from "./warehouse"

export const SupabaseTimeseriesTag = Query.Tag("supabase/project-timeseries")
export const SupabaseTrafficTag = Query.Tag("supabase/project-traffic")
export const SupabaseTopPathsTag = Query.Tag("supabase/project-top-paths")
export const SupabaseCallersTag = Query.Tag("supabase/project-callers")

/** The page's independently retried reads. */
export const ProjectSection = Schema.Literals([
	"timeseries",
	"traffic",
	"topPaths",
	"callers",
	"issues",
	"insights",
])
export type ProjectSection = typeof ProjectSection.Type

const TAG_OF = {
	timeseries: SupabaseTimeseriesTag,
	traffic: SupabaseTrafficTag,
	topPaths: SupabaseTopPathsTag,
	callers: SupabaseCallersTag,
	issues: SupabaseIssuesTag,
	insights: SupabaseInsightsTag,
} as const

/** One panel's Try again: its read alone. */
export class RetrySupabaseProjectSection extends Command.Service<RetrySupabaseProjectSection>()(
	"supabase/RetryProjectSection",
	{ args: { section: ProjectSection }, invalidates: ({ section }) => [TAG_OF[section]] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reload: every windowed read again (the advisors follow Supabase's schedule, not the window). */
export class RefreshSupabaseProject extends Command.Service<RefreshSupabaseProject>()(
	"supabase/RefreshProject",
	{
		invalidates: () => [
			SupabaseProjectsTag,
			SupabaseTimeseriesTag,
			SupabaseTrafficTag,
			SupabaseTopPathsTag,
			SupabaseCallersTag,
			SupabaseIssuesTag,
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const ProjectWindow = {
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	projectRef: Schema.String,
}
const BucketedWindow = { ...ProjectWindow, bucketSeconds: Schema.Number }

export class ReadSupabaseProjectTimeseries extends Query.Service<ReadSupabaseProjectTimeseries>()(
	"maple/ReadSupabaseProjectTimeseries",
	{
		args: BucketedWindow,
		success: Schema.Array(SupabaseProjectTimeseriesRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseTimeseriesTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, projectRef, bucketSeconds }) =>
		warehouseRead(
			Effect.map(
				getSupabaseProjectTimeseries({ data: { startTime, endTime, projectRef, bucketSeconds } }),
				(response) => response.buckets,
			),
		),
	)
}

export class ReadSupabaseApiTraffic extends Query.Service<ReadSupabaseApiTraffic>()(
	"maple/ReadSupabaseApiTraffic",
	{
		args: BucketedWindow,
		success: SupabaseApiTrafficResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseTrafficTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, projectRef, bucketSeconds }) =>
		warehouseRead(getSupabaseApiTraffic({ data: { startTime, endTime, projectRef, bucketSeconds } })),
	)
}

/** The ten busiest (method, path) pairs, shown under the bars on demand. */
export class ReadSupabaseApiTopPaths extends Query.Service<ReadSupabaseApiTopPaths>()(
	"maple/ReadSupabaseApiTopPaths",
	{
		args: ProjectWindow,
		success: SupabaseApiTopPathsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseTopPathsTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, projectRef }) =>
		warehouseRead(getSupabaseApiTopPaths({ data: { startTime, endTime, projectRef } })),
	)
}

export class ListSupabaseProjectCallers extends Query.Service<ListSupabaseProjectCallers>()(
	"maple/ListSupabaseProjectCallers",
	{
		args: BucketedWindow,
		success: SupabaseProjectCallersResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SupabaseCallersTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, projectRef, bucketSeconds }) =>
		warehouseRead(getSupabaseProjectCallers({ data: { startTime, endTime, projectRef, bucketSeconds } })),
	)
}

/** Advisors and slowest statements, polled on Supabase's schedule: keyed by the project alone. */
export class ReadSupabaseProjectInsights extends Query.Service<ReadSupabaseProjectInsights>()(
	"maple/ReadSupabaseProjectInsights",
	{
		args: { orgId: Schema.String, projectRef: Schema.String },
		success: SupabaseProjectInsights,
		error: LoadFailure,
		staleTime: "5 minutes",
		tags: [SupabaseInsightsTag],
	},
) {
	static readonly layer = this.toLayer(({ projectRef }) =>
		warehouseRead(getSupabaseProjectInsights({ data: { projectRef } })),
	)
}
