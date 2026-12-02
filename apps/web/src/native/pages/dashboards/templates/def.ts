// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The template gallery's props, Model, queries and what the view and update read from them. */
import { DashboardWidgetSchema } from "@maple/domain/http"
import type { V2DashboardTemplate } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDGET_CHART_TOKENS } from "../../../../page/dashboards/kit/chart-tokens"
import { DashboardsTemplatesSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListDashboardTemplates,
	PreviewDashboardTemplate,
	ReadTemplateReadiness,
} from "../../../queries/dashboard-templates"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadinessFilter } from "./data"
import { TemplatesMessage } from "./messages"

export const TemplatesProps = nativePageProps({ search: DashboardsTemplatesSearch })
export type TemplatesProps = typeof TemplatesProps.Type

/** What the preview asks the API for: the selection and its filled parameters. */
export const PreviewArgs = Schema.Struct({
	templateId: Schema.String,
	parameters: Schema.Record(Schema.String, Schema.String),
})

export const TemplatesModel = Schema.Struct({
	/** The selection as last read from the URL; a new one resets the preview. */
	routeTemplate: Schema.NullOr(Schema.String),
	nowMs: Schema.NullOr(Schema.Number),
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** The applied search, once typing settles. */
	query: Schema.String,
	filter: ReadinessFilter,
	/** The selection's preview: armed 250 ms after the template was picked (and after each parameter edit). */
	previewGeneration: Schema.Number,
	/** The template whose arming delay started; the catalogue's answer starts it once. */
	armingFor: Schema.NullOr(Schema.String),
	isPreviewArmed: Schema.Boolean,
	/** The preview request; `null` while unarmed or while a required parameter is empty. */
	previewArgs: Schema.NullOr(PreviewArgs),
	previewWidth: Schema.Number,
	/** The parameter form's values, by parameter key. */
	parameters: Schema.Record(Schema.String, Schema.String),
	isCreating: Schema.Boolean,
	/** Below `lg` the detail panel is a right sheet, open while a template is selected. */
	isSheetOpen: Schema.Boolean,
})
export type TemplatesModel = typeof TemplatesModel.Type

export const entryModel = (search: TemplatesProps["search"]): TemplatesModel => ({
	routeTemplate: search.template ?? null,
	nowMs: null,
	searchDraft: "",
	searchGeneration: 0,
	query: "",
	filter: "all",
	previewGeneration: 0,
	armingFor: null,
	isPreviewArmed: false,
	previewArgs: null,
	previewWidth: 0,
	parameters: {},
	isCreating: false,
	isSheetOpen: true,
})

type Args = { readonly props: TemplatesProps; readonly model: TemplatesModel }

export const TemplatesDef = Html.component({
	name: "DashboardTemplates",
	props: TemplatesProps,
	model: TemplatesModel,
	message: TemplatesMessage,
	queries: {
		templates: {
			query: ListDashboardTemplates,
			args: ({ props }: Args) => ({ orgId: props.context.orgId }),
			onChange: (result) =>
				AsyncResult.isSuccess(result) ? TemplatesMessage.ChangedTemplates() : undefined,
		},
		// Readiness fails open until it answers.
		metrics: {
			query: ReadTemplateReadiness,
			args: ({ props }: Args) => ({ orgId: props.context.orgId }),
		},
		preview: {
			query: PreviewDashboardTemplate,
			args: ({ props, model }: Args) =>
				model.previewArgs === null ? undefined : { orgId: props.context.orgId, ...model.previewArgs },
		},
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: WIDGET_CHART_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: Args) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

export type Queries = Parameters<Parameters<typeof TemplatesDef.view>[0]>[0]["queries"]

export const grantsOf = (props: TemplatesProps, queries: Queries): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

export const templatesOf = (queries: Queries): ReadonlyArray<V2DashboardTemplate> =>
	AsyncResult.isSuccess(queries.templates) ? queries.templates.value : []

export const selectedOf = (props: TemplatesProps, queries: Queries): V2DashboardTemplate | null =>
	Option.getOrNull(Arr.findFirst(templatesOf(queries), (template) => template.id === props.search.template))

/** Widgets past this many are not worth the warehouse round trip in a preview. */
export const MAX_PREVIEW_WIDGETS = 8

/** The v2 wire widget is the stored widget under another schema; decoding narrows its type. */
const decodeWidget = Schema.decodeUnknownOption(DashboardWidgetSchema)

/** The preview's widgets as stored widgets; one that will not decode is left out. */
export const previewWidgetsOf = (queries: Queries) =>
	AsyncResult.isSuccess(queries.preview)
		? Arr.flatMap(queries.preview.value.widgets, (widget) => Option.toArray(decodeWidget(widget)))
		: []
