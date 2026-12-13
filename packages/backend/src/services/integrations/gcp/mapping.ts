/**
 * Cloud Monitoring time series -> OTel metric rows, and Cloud Asset Inventory search results ->
 * inventory entries.
 *
 * Resource attributes follow the log receiver (`apps/ingest/src/gcp_logging.rs`), so a workload's
 * metrics and logs land on the same service: compute workloads are named after the workload,
 * everything else is `gcp/<resource type>`.
 */
import { gcpMetricLabelAttribute, type GcpMetric, type GcpMetricGroup } from "@maple/domain/gcp-metrics"
import {
	fmtMetricTs,
	type MetricAttrs,
	type MetricGaugeRow,
	type MetricSumRow,
} from "@maple/backend/services/warehouse/metric-rows"
import { timestampMs } from "@maple/backend/platform/time"
import {
	Number as Num,
	Option,
	Order,
	Predicate,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import {
	gcpAlignmentMs,
	type GcpBucketOptions,
	type GcpResourceSearchResult,
	type GcpTimeSeries,
} from "./api"

export const GCP_SCOPE_NAME = "gcp.monitoring"

const QUANTILES = [0.5, 0.95, 0.99]
const DELTA_TEMPORALITY = 1

export interface GcpMetricRows {
	readonly sumRows: Array<MetricSumRow>
	readonly gaugeRows: Array<MetricGaugeRow>
}

/**
 * `labels` are the series' resource labels: the project plus the group's `resourceLabels`;
 * `metricLabels` its metric labels, of which the group's `resourceMetricLabels` are read here.
 */
export const gcpResourceAttributes = (
	resourceType: string,
	labels: MetricAttrs,
	metricLabels: MetricAttrs,
): MetricAttrs => {
	const attributes: MetricAttrs = { "cloud.provider": "gcp", "gcp.resource.type": resourceType }
	const set = (key: string, value: string | undefined) => {
		if (value) attributes[key] = value
	}
	set("cloud.account.id", labels.project_id)

	// `location` names a zone for zonal resources and a region otherwise.
	const location = labels.zone ?? labels.location ?? labels.region
	const zone = location === undefined ? Option.none() : Str.match(/^(.+)-[a-z]$/)(location)
	set("cloud.region", Option.isSome(zone) ? zone.value[1] : location)
	if (Option.isSome(zone)) set("cloud.availability_zone", location)

	let workload: string | undefined
	if (resourceType === "cloud_run_revision") {
		workload = labels.service_name
		set("cloud.platform", "gcp_cloud_run")
		set("faas.name", workload)
	} else if (resourceType === "cloud_function") {
		workload = labels.function_name
		set("cloud.platform", "gcp_cloud_functions")
		set("faas.name", workload)
	} else if (resourceType === "k8s_container") {
		workload = labels.container_name
		set("cloud.platform", "gcp_kubernetes_engine")
		set("k8s.cluster.name", labels.cluster_name)
		set("k8s.namespace.name", labels.namespace_name)
		set("k8s.container.name", workload)
	} else if (resourceType === "k8s_node") {
		set("cloud.platform", "gcp_kubernetes_engine")
		set("k8s.cluster.name", labels.cluster_name)
	} else if (resourceType === "gce_instance") {
		workload = metricLabels.instance_name
		set("cloud.platform", "gcp_compute_engine")
		set("host.id", labels.instance_id)
		set("host.name", workload)
		set("gcp.gce.instance.name", workload)
	}
	let service = resourceType
	if (resourceType === "cloudsql_instance_database") {
		// Query Insights: `resource_id` is the instance's `project:instance`, the `database_id` of
		// its `cloudsql_database` series, so both read as one instance.
		service = "cloudsql_database"
		set("gcp.resource.labels.database_id", labels.resource_id)
	}
	attributes["service.name"] = workload || `gcp/${service}`

	for (const [label, value] of Rec.toEntries(labels)) attributes[`gcp.resource.labels.${label}`] = value
	return attributes
}

/**
 * Bounds of bucket `index`. Bucket 0 is the underflow bucket and the last one the overflow
 * bucket. The overflow bucket is open-ended and collapses to its one finite bound. The
 * underflow bucket starts at zero when its bound is positive, which is how Cloud Monitoring's
 * percentile reducers read it: a Cloud Run service answering in 3 ms has every request below
 * the first bound of 10 ms, and Google reports p50 5 ms for it, not 10.
 */
const bucketBounds = (options: GcpBucketOptions, index: number): readonly [number, number] => {
	const between = (bound: (edge: number) => number, lastEdge: number): readonly [number, number] => [
		index === 0 ? Num.ReducerMin.combine(0, bound(0)) : bound(Num.decrement(index)),
		bound(Num.ReducerMin.combine(index, lastEdge)),
	]
	if (options.linearBuckets) {
		const { numFiniteBuckets, width, offset = 0 } = options.linearBuckets
		return between((edge) => Num.sum(offset, Num.multiply(width, edge)), numFiniteBuckets)
	}
	if (options.exponentialBuckets) {
		const { numFiniteBuckets, growthFactor, scale } = options.exponentialBuckets
		return between((edge) => Num.multiply(scale, growthFactor ** edge), numFiniteBuckets)
	}
	const bounds = options.explicitBuckets?.bounds ?? []
	return between((edge) => bounds[edge] ?? 0, Num.decrement(bounds.length))
}

type GcpDistribution = NonNullable<NonNullable<GcpTimeSeries["points"]>[number]["value"]["distributionValue"]>

/** Quantile `q` by linear interpolation inside its bucket, as Cloud Monitoring's own percentile reducers do. */
export const distributionQuantile = (distribution: GcpDistribution, q: number): number | undefined => {
	const counts = Arr.map(distribution.bucketCounts ?? [], Number)
	const rank = Num.multiply(
		q,
		Arr.reduce(counts, 0, (sum, count) => Num.sum(sum, count)),
	)
	if (rank === 0 || distribution.bucketOptions === undefined) return undefined
	let seen = 0
	for (const [index, count] of counts.entries()) {
		if (count > 0 && Num.sum(seen, count) >= rank) {
			const [lower, upper] = bucketBounds(distribution.bucketOptions, index)
			return Num.sum(
				lower,
				Num.multiply(Num.subtract(upper, lower), Num.divideUnsafe(Num.subtract(rank, seen), count)),
			)
		}
		seen = Num.sum(seen, count)
	}
	return undefined
}

const toMs = (value: string | undefined): number | null => {
	const ms = value === undefined ? Number.NaN : timestampMs(value)
	return Number.isNaN(ms) ? null : ms
}

/** The `gcp_resources` columns of a search result, or undefined when it names no project. */
export const mapGcpResource = (result: GcpResourceSearchResult) => {
	// A project is found by its `projectId` attribute; everything else carries the id in its name.
	const attribute = result.additionalAttributes?.projectId
	const projectId = Predicate.isString(attribute) ? attribute : /\/projects\/([^/]+)/.exec(result.name)?.[1]
	if (projectId === undefined) return undefined
	// Pub/Sub answers its full path (`projects/<p>/topics/<id>`) as the display name.
	const displayName =
		Predicate.isString(result.displayName) && Str.startsWith("projects/")(result.displayName)
			? Str.slice(Num.increment(Option.getOrElse(Str.lastIndexOf("/")(result.displayName), () => -1)))(
					result.displayName,
				)
			: result.displayName
	return {
		name: result.name,
		assetType: result.assetType,
		projectId,
		location: result.location ?? null,
		displayName: displayName ?? null,
		state: result.state ?? null,
		labels: result.labels ?? {},
		resourceCreatedAt: toMs(result.createTime),
		resourceUpdatedAt: toMs(result.updateTime),
	}
}

/** A group of more series than Maple keeps: see `GcpMetricGroup.top`. */
export type GcpTopGroup = GcpMetricGroup & { readonly top: NonNullable<GcpMetricGroup["top"]> }

const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const resourceKey = (group: GcpMetricGroup, series: GcpTimeSeries) => {
	const labels = series.resource.labels ?? {}
	return encodeJsonSync([labels.project_id, ...Arr.map(group.resourceLabels, (label) => labels[label])])
}

/** A series of a top group by its resource and its item, whichever metric it is of. */
export const gcpTopKey = (group: GcpTopGroup, series: GcpTimeSeries) =>
	encodeJsonSync([resourceKey(group, series), series.metric.labels?.[group.top.label]])

/**
 * The items a top group keeps, by `gcpTopKey`: per resource, the `limit` series of the ranking
 * metric with the largest total over the window. An item with none is not kept.
 */
export const gcpTopSeries = (
	group: GcpTopGroup,
	series: ReadonlyArray<GcpTimeSeries>,
): ReadonlySet<string> => {
	const byResource = new Map<string, Array<{ readonly key: string; readonly total: number }>>()
	for (const item of series) {
		const total = Arr.reduce(item.points ?? [], 0, (sum, point) =>
			Num.sum(sum, point.value.doubleValue ?? Number(point.value.int64Value ?? 0)),
		)
		if (!(total > 0)) continue
		const resource = resourceKey(group, item)
		const ranked = byResource.get(resource) ?? []
		ranked.push({ key: gcpTopKey(group, item), total })
		byResource.set(resource, ranked)
	}
	return new Set(
		Arr.flatMap([...byResource.values()], (ranked) =>
			Arr.map(
				Arr.sort(
					ranked,
					Order.flip(
						Order.mapInput(Order.Number, (item: { readonly total: number }) => item.total),
					),
				).slice(0, group.top.limit),
				(item) => item.key,
			),
		),
	)
}

/**
 * Rows for one metric's series. A point is kept when it ends inside `(startMs, endMs]`: the query
 * interval is closed, so the point ending at `startMs` was already taken by the previous window.
 */
export const mapGcpTimeSeries = (
	query: {
		readonly group: GcpMetricGroup
		readonly metric: GcpMetric
		readonly startMs: number
		readonly endMs: number
	},
	series: ReadonlyArray<GcpTimeSeries>,
): GcpMetricRows => {
	const { group, metric } = query
	const rows: GcpMetricRows = { sumRows: [], gaugeRows: [] }
	for (const item of series) {
		// Cloud Run traffic on Google's default domain is counted under a load balancer rule with
		// no URL map: a load balancer the customer does not have.
		if (group.resourceType === "https_lb_rule" && !item.resource.labels?.url_map_name) continue
		const metricLabels = item.metric.labels ?? {}
		const resourceAttributes = gcpResourceAttributes(
			group.resourceType,
			item.resource.labels ?? {},
			metricLabels,
		)
		const attributes: MetricAttrs = { ...metric.attributes }
		for (const label of metric.labels) {
			const value = metricLabels[label]
			if (value !== undefined) attributes[gcpMetricLabelAttribute(label)] = value
		}
		const row = (endMs: number, value: number, metricAttributes: MetricAttrs): MetricGaugeRow => ({
			timestamp: fmtMetricTs(endMs),
			start_timestamp: fmtMetricTs(
				metric.kind === "sum" ? Num.subtract(endMs, gcpAlignmentMs(query)) : endMs,
			),
			metric_name: metric.name,
			metric_description: metric.description,
			metric_unit: metric.unit,
			metric_attributes: metricAttributes,
			service_name: resourceAttributes["service.name"] ?? "",
			resource_schema_url: "",
			resource_attributes: resourceAttributes,
			scope_schema_url: "",
			scope_name: GCP_SCOPE_NAME,
			scope_version: "",
			scope_attributes: {},
			value: Num.multiply(value, metric.scale),
			flags: 0,
			exemplars_trace_id: [],
			exemplars_span_id: [],
			exemplars_timestamp: [],
			exemplars_value: [],
			exemplars_filtered_attributes: [],
		})
		for (const point of item.points ?? []) {
			const endMs = timestampMs(point.interval.endTime)
			if (!(endMs > query.startMs && endMs <= query.endMs)) continue
			if (metric.kind === "quantiles") {
				for (const q of QUANTILES) {
					const value = distributionQuantile(point.value.distributionValue ?? {}, q)
					if (value !== undefined)
						rows.gaugeRows.push(row(endMs, value, { ...attributes, quantile: String(q) }))
				}
				continue
			}
			const value =
				point.value.doubleValue ??
				Number(point.value.int64Value ?? point.value.distributionValue?.count ?? 0)
			if (!Number.isFinite(value)) continue
			if (metric.kind === "gauge") {
				rows.gaugeRows.push(row(endMs, value, attributes))
			} else if (value > 0) {
				// An idle minute is a zero delta: nothing to store.
				rows.sumRows.push({
					...row(endMs, value, attributes),
					aggregation_temporality: DELTA_TEMPORALITY,
					is_monotonic: true,
				})
			}
		}
	}
	return rows
}
