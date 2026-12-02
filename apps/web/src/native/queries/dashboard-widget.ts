// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The widget editor's reads: the live board it edits, and one preview request's answer. */
import { DashboardDocument } from "@maple/domain/http"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { documentStream } from "../../data/collections/document-stream"
import { fetchWidgetData, toWidgetFailure, WidgetFailure } from "../../page/dashboards/kit/widget-data"

/** The board's row, decoded, as it changes; `null` when the org has no such board. */
export class LiveWidgetBoard extends Query.StreamService<LiveWidgetBoard>()("maple/LiveWidgetBoard", {
	args: { orgId: Schema.String, dashboardId: Schema.String },
	success: Schema.NullOr(DashboardDocument),
}) {
	static readonly layer = this.toLayer(({ orgId, dashboardId }) =>
		documentStream(orgId, dashboardId, (document) => Option.getOrNull(document)),
	)
}

/** One preview request's rows, by the planned request (`WidgetGate`'s `request`). */
export class ReadWidgetPreview extends Query.Service<ReadWidgetPreview>()("maple/ReadWidgetPreview", {
	args: {
		key: Schema.String,
		endpoint: Schema.String,
		params: Schema.Record(Schema.String, Schema.Unknown),
	},
	success: Schema.Unknown,
	error: WidgetFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) =>
				({ endpoint, params }) =>
					fetchWidgetData(endpoint, params).pipe(
						Effect.mapError(toWidgetFailure),
						Effect.provideContext(context),
					),
		),
	)
}
