import { chartFamilyForChartId, widgetTypeByVisualization } from "@maple/domain/http"
import type { DashboardTemplatePreviewKind } from "@maple/domain/http"
import { memoize } from "effect/Function"
import { blankTemplate } from "./application/blank"
import { dotnetRuntimeTemplate } from "./application/dotnet-runtime"
import { errorTrackingTemplate } from "./application/error-tracking"
import { goRuntimeTemplate } from "./application/go-runtime"
import { grpcServiceTemplate } from "./application/grpc-service"
import { httpEndpointsTemplate } from "./application/http-endpoints"
import { jvmRuntimeTemplate } from "./application/jvm-runtime"
import { metricOverviewTemplate } from "./application/metric-overview"
import { nodejsRuntimeTemplate } from "./application/nodejs-runtime"
import { platformOverviewTemplate } from "./application/platform-overview"
import { pythonRuntimeTemplate } from "./application/python-runtime"
import { serviceHealthTemplate } from "./application/service-health"
import { topErrorsTemplate } from "./application/top-errors"
import { mongodbTemplate } from "./database/mongodb"
import { mysqlTemplate } from "./database/mysql"
import { postgresTemplate } from "./database/postgres"
import { redisTemplate } from "./database/redis"
import { cloudflareTemplate } from "./infrastructure/cloudflare"
import { gcpTemplate } from "@maple/domain/dashboard-templates/gcp"
import { planetscaleTemplate } from "./infrastructure/planetscale"
import { vercelTemplate } from "./infrastructure/vercel"
import { hostMetricsTemplate } from "./infrastructure/host-metrics"
import { kubernetesClusterTemplate } from "./infrastructure/kubernetes-cluster"
import { dockerContainersTemplate } from "./infrastructure/docker-containers"
import { kubernetesPodTemplate } from "./infrastructure/kubernetes-pod"
import { kafkaTemplate } from "./messaging/kafka"
import { natsTemplate } from "./messaging/nats"
import { rabbitmqTemplate } from "./messaging/rabbitmq"
import type {
	TemplateDefinition,
	TemplateMetadata,
	TemplateParameterValues,
	TemplatePreviewWidget,
} from "./types"
import { hasNoWhereSpelling } from "@maple/domain/where-clause"
import { Number as Num, Array as Arr } from "effect"

export const DASHBOARD_TEMPLATES: ReadonlyArray<TemplateDefinition> = [
	serviceHealthTemplate,
	errorTrackingTemplate,
	platformOverviewTemplate,
	httpEndpointsTemplate,
	topErrorsTemplate,
	metricOverviewTemplate,
	jvmRuntimeTemplate,
	nodejsRuntimeTemplate,
	goRuntimeTemplate,
	dotnetRuntimeTemplate,
	pythonRuntimeTemplate,
	grpcServiceTemplate,
	blankTemplate,
	postgresTemplate,
	mongodbTemplate,
	redisTemplate,
	mysqlTemplate,
	cloudflareTemplate,
	planetscaleTemplate,
	gcpTemplate,
	vercelTemplate,
	hostMetricsTemplate,
	kubernetesClusterTemplate,
	kubernetesPodTemplate,
	dockerContainersTemplate,
	kafkaTemplate,
	natsTemplate,
	rabbitmqTemplate,
]

const TEMPLATE_BY_ID = new Map<string, TemplateDefinition>(Arr.map(DASHBOARD_TEMPLATES, (t) => [t.id, t]))

export function getTemplate(id: string): TemplateDefinition | undefined {
	return TEMPLATE_BY_ID.get(id)
}

// Read as a structured metric selector, never written into filter text.
const SELECTOR_PARAMETERS: ReadonlyArray<string> = ["metric_name", "metric_type"]

/**
 * The template's parameters no widget filter can spell. A template writes them into where-clause
 * text, and a clause that does not parse is dropped: the dashboard would read every service.
 */
export const unspellableTemplateParameters = (
	template: Pick<TemplateDefinition, "parameters">,
	values: TemplateParameterValues,
): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(template.parameters, (parameter) => {
			const value = values[parameter.key]
			return (
				!Arr.contains(SELECTOR_PARAMETERS, parameter.key) &&
				value !== undefined &&
				hasNoWhereSpelling(value)
			)
		}),
		(parameter): string => parameter.key,
	)

/** What a caller says about them: one sentence, naming each. */
export const unspellableTemplateParametersMessage = (keys: ReadonlyArray<string>): string =>
	`Template parameter ${Arr.join(keys, ", ")} holds both a single and a double quote, which no dashboard filter can match exactly.`

/**
 * Panel type of a template widget, for the thumbnail. `chartId` disambiguates the
 * three panel types that share `visualization: "chart"`; everything else maps
 * straight through the shared widget-type table, so a gauge no longer reports
 * itself as a table.
 */
function previewKindForWidget(visualization: string, chartId: unknown): DashboardTemplatePreviewKind {
	if (visualization === "chart") {
		return chartFamilyForChartId(typeof chartId === "string" ? chartId : undefined)
	}
	return widgetTypeByVisualization(visualization)?.panelType ?? "line"
}

/**
 * What a viewer first sees: the root canvas, then each section's first tab, stacked
 * in order. A widget's `layout.y` is relative to its container, so each container
 * starts below the previous one.
 */
export function buildTemplatePreview(template: TemplateDefinition): TemplatePreviewWidget[] {
	const { widgets, sections = [] } = template.build({})
	const containers = [
		Arr.filter(widgets, (w) => w.sectionId === undefined),
		...Arr.map(sections, (section) =>
			Arr.filter(widgets, (w) => w.sectionId === section.id && w.tabId === section.tabs[0]?.id),
		),
	]
	let top = 0
	return Arr.flatMap(containers, (container) => {
		const offset = top
		top = Num.sum(
			top,
			Num.ReducerMax.combineAll([0, ...Arr.map(container, (w) => Num.sum(w.layout.y, w.layout.h))]),
		)
		return Arr.map(container, (w) => ({
			x: w.layout.x,
			y: Num.sum(w.layout.y, offset),
			w: w.layout.w,
			h: w.layout.h,
			kind: previewKindForWidget(w.visualization, w.display.chartId),
			title: w.display.title ?? "",
		}))
	})
}

// Previews are derived from the (pure, deterministic) template builds; compute once, on first use.
const templatePreview = memoize(buildTemplatePreview)

export function listTemplateMetadata(): TemplateMetadata[] {
	return Arr.map(DASHBOARD_TEMPLATES, (t) => ({
		id: t.id,
		name: t.name,
		description: t.description,
		category: t.category,
		tags: t.tags,
		// `requirements` is the long-standing public prose field; it is now
		// derived so the structured `requirement` stays the single source.
		requirements: t.requirement ? [t.requirement.label] : [],
		requirement: t.requirement ?? null,
		requiredMetricPrefixes: t.requiredMetricPrefixes ?? [],
		anyOfMetricPrefixes: t.anyOfMetricPrefixes ?? [],
		parameters: t.parameters,
		preview: templatePreview(t),
	}))
}

export type {
	TemplateDefinition,
	TemplateMetadata,
	TemplateParameterValues,
	TemplatePreviewWidget,
	WidgetDef,
} from "./types"
