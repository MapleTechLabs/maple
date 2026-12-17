/** The template gallery's catalogue reads: search, readiness against the org's metrics, parameters. */
import type { V2DashboardTemplate, V2DashboardTemplatePreview } from "@maple/domain/http/v2"
import { ALL_VALUE, type ResolvedVariable, type VariableValues } from "@maple/query-client"
import { countLabel } from "@maple/ui/lib/format"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"

export const ReadinessFilter = Schema.Literals(["all", "ready", "needs-setup"])
export type ReadinessFilter = typeof ReadinessFilter.Type

/** The subset of a metric row readiness reads. */
export const MetricSeen = Schema.Struct({ metricName: Schema.String, lastSeen: Schema.String })
export type MetricSeen = typeof MetricSeen.Type

/** The empty-dashboard template, pinned below the list and excluded from every count. */
export const BLANK_TEMPLATE_ID = "blank"

export const CATEGORY_LABELS = new Map([
	["application", "Application"],
	["database", "Databases"],
	["infrastructure", "Infrastructure"],
	["messaging", "Messaging"],
])

export const CATEGORY_ORDER = ["application", "database", "infrastructure", "messaging"] as const

/** "3 stats · 3 charts": line, area and bar all read as charts. */
export const compositionLabel = (preview: V2DashboardTemplate["preview"]): string => {
	const stats = Arr.filter(preview, (widget) => widget.kind === "stat").length
	const tables = Arr.filter(preview, (widget) => widget.kind === "table").length
	const lists = Arr.filter(preview, (widget) => widget.kind === "list").length
	const charts = Num.subtract(Num.subtract(Num.subtract(preview.length, stats), tables), lists)
	return Arr.join(
		Arr.filter(
			[
				stats > 0 ? countLabel(stats, "stat") : null,
				charts > 0 ? countLabel(charts, "chart") : null,
				tables > 0 ? countLabel(tables, "table") : null,
				lists > 0 ? countLabel(lists, "list") : null,
			],
			(part) => part !== null,
		),
		" · ",
	)
}

export const widgetCountLabel = (template: V2DashboardTemplate): string =>
	countLabel(template.preview.length, "widget")

/** Matches name, description and tags. */
export const templateMatches = (template: V2DashboardTemplate, query: string): boolean => {
	const needle = Str.toLowerCase(Str.trim(query))
	if (needle.length === 0) return true
	return (
		Str.includes(needle)(Str.toLowerCase(template.name)) ||
		Str.includes(needle)(Str.toLowerCase(template.description)) ||
		Arr.some(template.tags, (tag) => Str.includes(needle)(Str.toLowerCase(tag)))
	)
}

/** Where a gated template sends you to fix the gap. */
export const setupHref = (template: V2DashboardTemplate): string =>
	template.requirement?.kind === "integration" ? "/sources/new" : "/settings/ingestion"

const TEMPLATE_ICONS = new Map<string, IconName>([
	["service-health", "PulseIcon"],
	["error-tracking", "CircleWarningIcon"],
	["platform-overview", "LayersIcon"],
	["http-endpoints", "GlobeIcon"],
	["top-errors", "AlertWarningIcon"],
	["metric-overview", "ChartLineIcon"],
	["jvm-runtime", "OpenjdkIcon"],
	["nodejs-runtime", "NodejsIcon"],
	["go-runtime", "FrameworkGoIcon"],
	["dotnet-runtime", "CsharpIcon"],
	["python-runtime", "FrameworkPythonIcon"],
	["grpc-service", "NetworkNodesIcon"],
	["blank", "GridSquareCirclePlusIcon"],
	["postgres-overview", "PostgresIcon"],
	["mysql-overview", "MysqlIcon"],
	["redis-overview", "RedisIcon"],
	["mongodb-overview", "MongodbIcon"],
	["cloudflare", "CloudflareBrandIcon"],
	["gcp", "GoogleCloudIcon"],
	["planetscale", "PlanetScaleIcon"],
	["vercel", "VercelIcon"],
	["host-metrics", "ServerIcon"],
	["kubernetes-cluster", "KubernetesIcon"],
	["kubernetes-pod", "KubernetesIcon"],
	["kafka-overview", "KafkaIcon"],
	["nats-overview", "NatsIcon"],
	["rabbitmq-overview", "RabbitmqIcon"],
])

const CATEGORY_ICONS = new Map<string, IconName>([
	["application", "ChartLineIcon"],
	["database", "DatabaseIcon"],
	["infrastructure", "ServerIcon"],
	["messaging", "PaperPlaneIcon"],
])

/** The template's own mark, else its category's. */
export const templateIcon = (templateId: string, category: string): IconName =>
	TEMPLATE_ICONS.get(templateId) ?? CATEGORY_ICONS.get(category) ?? "ChartLineIcon"

/** The window `listMetrics` looks back over. */
export const READINESS_WINDOW_LABEL = "the last 24 h"

export interface TemplateReadiness {
	readonly ready: boolean
	readonly missingLabel: string | null
	readonly prefixLabel: string | null
	readonly metricCount: number
	readonly lastSeen: string | null
}

const READY: TemplateReadiness = {
	ready: true,
	missingLabel: null,
	prefixLabel: null,
	metricCount: 0,
	lastSeen: null,
}

const prefixLabel = (prefix: string): string | null => (prefix === "" ? null : `${prefix}*`)

const firstPrefixLabel = (prefixes: ReadonlyArray<string>): string | null =>
	Option.getOrNull(Arr.findFirst(Arr.map(prefixes, prefixLabel), (value) => value !== null))

/** `metrics: null` (unknown) reads every template as ready. */
export const computeReadiness = (
	templates: ReadonlyArray<V2DashboardTemplate>,
	metrics: ReadonlyArray<MetricSeen> | null,
): ReadonlyMap<string, TemplateReadiness> => {
	if (metrics === null) return new Map(Arr.map(templates, (template) => [template.id, READY]))
	const matches = (prefix: string) =>
		prefix === "" ? metrics : Arr.filter(metrics, (metric) => Str.startsWith(prefix)(metric.metricName))
	return new Map(
		Arr.map(templates, (template): [string, TemplateReadiness] => {
			const required = template.requiredMetricPrefixes
			// A renamed metric family: the org needs a metric under one of its names, not each.
			const anyOf = template.anyOfMetricPrefixes ?? []
			const prefixes = [...required, ...anyOf]
			if (prefixes.length === 0) return [template.id, READY]
			const matchedRequired = Arr.map(required, matches)
			const matchedAnyOf = Arr.map(anyOf, matches)
			const ready =
				Arr.every(matchedRequired, (rows) => rows.length > 0) &&
				(anyOf.length === 0 || Arr.some(matchedAnyOf, (rows) => rows.length > 0))
			const matched = [...matchedRequired, ...matchedAnyOf]
			const flat = matched.flat()
			// Of a renamed family, name the member that arrives: the first is only the current name.
			const arriving = Arr.filter(prefixes, (_, index) => (matched[index]?.length ?? 0) > 0)
			return [
				template.id,
				{
					ready,
					missingLabel: ready
						? null
						: (template.requirement?.missing ?? `no ${firstPrefixLabel(prefixes) ?? "data"}`),
					prefixLabel: firstPrefixLabel(ready ? arriving : prefixes),
					metricCount: new Set(Arr.map(flat, (metric) => metric.metricName)).size,
					lastSeen: Arr.reduce<(typeof flat)[number], string | null>(flat, null, (latest, metric) =>
						latest === null || metric.lastSeen > latest ? metric.lastSeen : latest,
					),
				},
			]
		}),
	)
}

/**
 * What a template's variables start on with no options loaded: the declared default, else All.
 * Without these a `"$project"` filter reaches the query literally.
 */
export const previewVariableValues = (variables: V2DashboardTemplatePreview["variables"]): VariableValues =>
	Rec.fromEntries(
		Arr.flatMap(variables, (variable): ReadonlyArray<readonly [string, ResolvedVariable]> =>
			variable.defaultValue !== undefined && variable.defaultValue !== ""
				? [[variable.name, { value: variable.defaultValue, isAll: false, options: [] }]]
				: variable.includeAll === true
					? [[variable.name, { value: ALL_VALUE, isAll: true, options: [] }]]
					: [],
		),
	)

/** The parameters a template is asked with: trimmed, and only those filled in. */
export const filledParametersOf = (
	parameters: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
	Rec.fromEntries(
		Arr.filter(
			Arr.map(Rec.toEntries(parameters), ([key, value]) => [key, Str.trim(value)] as const),
			([, value]) => value.length > 0,
		),
	)

/** The labels of the required parameters still empty. */
export const missingRequiredOf = (
	template: Pick<V2DashboardTemplate, "parameters">,
	parameters: Readonly<Record<string, string>>,
): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(
			template.parameters,
			(parameter) => parameter.required && Str.trim(parameters[parameter.key] ?? "") === "",
		),
		(parameter) => parameter.label,
	)
