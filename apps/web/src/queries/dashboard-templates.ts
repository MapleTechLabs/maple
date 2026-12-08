// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The template gallery's reads: the catalogue, readiness, a template's preview and its tiles' data. */
import { DashboardTemplateId } from "@maple/domain/http"
import { LIST_LIMIT_MAX, V2DashboardTemplate, V2DashboardTemplatePreview } from "@maple/domain/http/v2"
import { listMetrics } from "@maple/web-data/warehouse/metrics"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Query } from "effect/ui"
import { Array as Arr, Effect, Record as Rec, Schema, String as Str } from "effect"
import { fetchWidgetData, toWidgetFailure, WidgetFailure } from "../pages/dashboards/model/kit/widget-data"
import { MapleApiV2Client } from "../platform/api-clients"
import { MetricSeen } from "../pages/dashboards/templates/data"
import { warehouseRead } from "./warehouse"

const decodeTemplateId = Schema.decodeUnknownEffect(DashboardTemplateId)

/** Every template in the catalogue. */
export class ListDashboardTemplates extends Query.Service<ListDashboardTemplates>()(
	"maple/ListDashboardTemplates",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2DashboardTemplate),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				Effect.mapBoth(client.dashboards.listTemplates({ query: { limit: LIST_LIMIT_MAX } }), {
					onSuccess: (response) => response.data,
					onFailure: toLoadFailure,
				}),
		),
	)
}

/** Readiness reads the org's metric names from the last 24 h (up to 1000); it fails open. */
export class ReadTemplateReadiness extends Query.Service<ReadTemplateReadiness>()(
	"maple/ReadTemplateReadiness",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(MetricSeen),
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) => () =>
				warehouseRead(
					Effect.map(listMetrics({ data: { limit: 1000 } }), (response) =>
						Arr.map(response.data, (metric) => ({
							metricName: metric.metricName,
							lastSeen: metric.lastSeen,
						})),
					),
				).pipe(Effect.provideContext(context)),
		),
	)
}

const parametersPayload = (parameters: Readonly<Record<string, string>>) => {
	const entries = Arr.filter(Rec.toEntries(parameters), ([, value]) => Str.trim(value).length > 0)
	return entries.length > 0 ? { parameters: Rec.fromEntries(entries) } : {}
}

/** The template's own build for these parameters, nothing persisted. */
export class PreviewDashboardTemplate extends Query.Service<PreviewDashboardTemplate>()(
	"maple/PreviewDashboardTemplate",
	{
		args: {
			orgId: Schema.String,
			templateId: Schema.String,
			parameters: Schema.Record(Schema.String, Schema.String),
		},
		success: V2DashboardTemplatePreview,
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ templateId, parameters }) =>
					Effect.flatMap(decodeTemplateId(templateId), (template_id) =>
						client.dashboards.previewTemplate({
							params: { template_id },
							payload: parametersPayload(parameters),
						}),
					).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** One preview tile's data, by its planned request. */
export class ReadTemplateTile extends Query.Service<ReadTemplateTile>()("maple/ReadTemplateTile", {
	args: {
		key: Schema.String,
		endpoint: Schema.String,
		params: Schema.Record(Schema.String, Schema.Unknown),
		/** A refresh generation: a newer one reads the same request again. */
		generation: Schema.optionalKey(Schema.Number),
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
