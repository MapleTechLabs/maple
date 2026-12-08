// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's sources, their volumes and the clock the list reads at, as queries keyed by org. */
import { V2SourceUsageSummary } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { Clock, Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { listSourcePages, readSourcesUsage, SourceList } from "../pages/sources/model/kit/data"

/** Every query of the sources list; a write to a source invalidates it. */
export const SourcesListTag = Query.Tag("sources-list")
/** Every query of the sources' volumes. */
export const SourcesUsageTag = Query.Tag("sources-usage")

/** Every page of the org's sources, its failure a `LoadFailure`. */
const sourcesListRead = () => Effect.mapError(listSourcePages, toLoadFailure)

/** Every source's volume over the last 24 hours, its failure a `LoadFailure`. */
const sourcesUsageRead = () => Effect.mapError(readSourcesUsage, toLoadFailure)

/** Every page of the org's sources. */
export class ListSources extends Query.Service<ListSources>()("maple/ListSources", {
	args: { orgId: Schema.String },
	success: SourceList,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SourcesListTag],
	persist: true,
}) {
	static readonly layer = this.toLayer(sourcesListRead)
}

/** Every source's volume over the last 24 hours; the list shows without it. */
export class ListSourcesUsage extends Query.Service<ListSourcesUsage>()("maple/ListSourcesUsage", {
	args: { orgId: Schema.String },
	success: V2SourceUsageSummary,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [SourcesUsageTag],
}) {
	static readonly layer = this.toLayer(sourcesUsageRead)
}

/** The clock the list's relative times read at: once per visit. */
export class ReadSourcesClock extends Query.Service<ReadSourcesClock>()("maple/ReadSourcesClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
