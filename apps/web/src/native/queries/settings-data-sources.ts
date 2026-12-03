// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Data sources tab's reads: every source, and one source's catalog. */
import { Query } from "@effect/ui"
import { ExternalDataSourceId } from "@maple/domain/data-sources"
import { V2DataSource, V2DataSourceCatalog } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../platform/api-clients"
import { readAllPages } from "../../platform/read-all-pages"

/** A source connected, saved, tested, refreshed or deleted: the list reads again. */
export const DataSourcesTag = Query.Tag("dataSources")
export const DataSourceCatalogTag = Query.Tag("dataSourceCatalog")

/** Every source, page by page, so none past the first page is hidden. */
export class ListDataSources extends Query.Service<ListDataSources>()("maple/ListDataSources", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2DataSource),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DataSourcesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				readAllPages((cursor) => client.dataSources.list({ query: { limit: 100, cursor } })).pipe(
					Effect.mapError(toLoadFailure),
				),
		),
	)
}

/** One source's tables and resources, read afresh each time the source opens. */
export class ReadDataSourceCatalog extends Query.Service<ReadDataSourceCatalog>()(
	"maple/ReadDataSourceCatalog",
	{
		args: { orgId: Schema.String, id: ExternalDataSourceId },
		success: V2DataSourceCatalog,
		error: LoadFailure,
		staleTime: "0 seconds",
		tags: [DataSourceCatalogTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					Effect.mapError(client.dataSources.catalog({ params: { id } }), toLoadFailure),
		),
	)
}
