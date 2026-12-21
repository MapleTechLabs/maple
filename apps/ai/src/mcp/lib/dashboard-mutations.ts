import {
	Clock,
	DateTime,
	Effect,
	Option,
	Ref,
	Result,
	Schema,
	SchemaIssue,
	SchemaTransformation,
	Array as Arr,
	String as Str,
} from "effect"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { randomUUID } from "node:crypto"
import {
	DashboardId,
	DashboardWidgetSchema,
	type DashboardConcurrencyError,
	type DashboardNotFoundError,
	type DashboardPersistenceError,
	type DashboardStoredConfigInvalidError,
	type DashboardValidationError,
	IsoDateTimeString,
	WidgetDataSourceSchema,
	defaultWidgetLayout,
	findNextPosition,
	WIDGET_TYPES,
	type DashboardDocument,
	type PanelType,
	widgetTypeByVisualization,
	withWidgets,
} from "@maple/domain/http"
import type { DashboardRow } from "@maple/domain/mcp-outputs"
import * as Policy from "@maple/domain/policy"
import { addsRawSql, WIDGET_DATA_SOURCE_KINDS, type WidgetDataSources } from "@maple/widgets/dashboard"
import { CurrentMcpTenant } from "../tenant"
import { stringifyJson } from "./json"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { McpAuthInvalidError, McpInvalidInputError, McpQueryError } from "../tools/types"

const decodeDashboardId = Schema.decodeUnknownEffect(DashboardId)

export type DashboardWidget = typeof DashboardWidgetSchema.Type

const decodeIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)

const parseJsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))
const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

// BOUNDARY: `hint` reads the parsed JSON before the schema decodes it.
const jsonTransformation = (hint: (value: unknown) => string | undefined) =>
	SchemaTransformation.transformEffect<unknown, string>({
		decode: (text) =>
			parseJsonValue(text).pipe(
				Effect.mapError((error) => error.issue),
				Effect.flatMap((value) => {
					const message = hint(value)
					return message === undefined
						? Effect.succeed(value)
						: Effect.fail(new SchemaIssue.InvalidValue({ message }, value))
				}),
			),
		encode: (value) => encodeJsonValue(value).pipe(Effect.mapError((error) => error.issue)),
	})

const noHint = (): undefined => undefined

/** Published like `P.json`, so every JSON-text parameter carries the same media type. */
const JSON_MEDIA_TYPE = "application/json"

/**
 * A JSON-in-a-string parameter, published as a plain string and decoded against `schema`.
 *
 * `P.json` would also publish the object form, and the dashboard schemas run to 10-23 KB of JSON
 * Schema each; `describe_dashboard_schema` is where their shape is documented. `hint` may reject
 * a parsed value with a corrective message before the schema's own (much longer) failure.
 */
// BOUNDARY: `hint` reads the parsed JSON before the schema decodes it.
export const jsonText = <S extends Schema.Codec<unknown, unknown>>(
	schema: S,
	description: string,
	hint: (value: unknown) => string | undefined = noHint,
) =>
	Schema.String.annotate({ description, contentMediaType: JSON_MEDIA_TYPE }).pipe(
		Schema.decodeTo(schema, jsonTransformation(hint)),
	)

/**
 * The optional form. The description goes on the property: a schema with an identifier (a
 * `Schema.Class`, the data-source union) publishes as a `$ref`, which would otherwise carry it.
 */
// BOUNDARY: `hint` reads the parsed JSON before the schema decodes it.
export const optionalJsonText = <S extends Schema.Codec<unknown, unknown>>(
	schema: S,
	description: string,
	hint: (value: unknown) => string | undefined = noHint,
) =>
	Schema.optional(Schema.String.pipe(Schema.decodeTo(schema, jsonTransformation(hint)))).annotate({
		description,
		contentMediaType: JSON_MEDIA_TYPE,
	})

/**
 * v2 data sources were `{ endpoint, params }`; v3 is a `kind`-discriminated
 * union. The MCP tool descriptions taught v2 long after the decoders moved to
 * v3, so this shape is what an agent trained on the old text — or on a stale
 * transcript — still sends. The raw decode error for a four-arm union is a wall
 * of per-arm failures that buries the one thing worth saying.
 *
 * Reject legacy sources (a string `endpoint` without `kind`) with the v3 equivalent.
 * Guessing a route for an invented endpoint would persist a blank widget.
 */
const LegacyDataSource = Schema.Struct({
	endpoint: Schema.String,
	// A v3 source always carries `kind`; its absence is what identifies the legacy shape.
	kind: Schema.optionalKey(Schema.Undefined),
})

const decodeLegacyDataSource = Schema.decodeUnknownResult(LegacyDataSource)

export const legacyDataSourceHint = (value: unknown): string | undefined => {
	const decoded = decodeLegacyDataSource(value)
	if (Result.isFailure(decoded)) return undefined

	const { endpoint } = decoded.success
	const equivalent =
		endpoint === "markdown_static" || endpoint === "markdown"
			? '{"kind":"static"}'
			: endpoint === "raw_sql_chart"
				? '{"kind":"raw_sql","sql":"SELECT …"}'
				: Str.startsWith("custom_query_builder_")(endpoint)
					? `{"kind":"query","resultShape":"${Str.slice("custom_query_builder_".length)(endpoint)}","queries":[…]}`
					: `{"kind":"route","endpoint":"${endpoint}","params":{…}}`

	return (
		`This is the legacy v2 data-source shape (\`{"endpoint":"${endpoint}", …}\`). ` +
		`Widgets now use a \`kind\`-discriminated union — the v3 equivalent is \`${equivalent}\`. ` +
		"Note that a `query` source spreads `queries`/`formulas` at the TOP LEVEL (not under `params`) " +
		'and requires `resultShape`. Call `describe_dashboard_schema` with `section: "data_sources"` for the full shapes.'
	)
}

/** Every data-source arm with its minimal shape, for errors that would otherwise list union failures. */
export const DATA_SOURCE_VARIANTS =
	'`{"kind":"query","resultShape":"timeseries"|"breakdown"|"list"|...,"queries":[...]}` (query builder), ' +
	'`{"kind":"raw_sql","sql":"SELECT ... WHERE $__orgFilter AND $__timeFilter(Timestamp)"}`, ' +
	'`{"kind":"promql","query":"sum(rate(...[$__rate_interval]))","legendFormat":"{{job}}","displayType":"line"}`, ' +
	'`{"kind":"route","endpoint":"...","params":{...}}`, ' +
	'or `{"kind":"static"}` (markdown note: panel_type markdown with display `{"markdown":{"content":"..."}}`)'

const decodeKindField = Schema.decodeUnknownResult(Schema.Struct({ kind: Schema.Unknown }))
const decodeObject = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown))

/** A data source whose `kind` is missing or unknown: name the arms instead of four union failures. */
export const dataSourceKindHint = (value: unknown): string | undefined => {
	const legacy = legacyDataSourceHint(value)
	if (legacy !== undefined) return legacy
	if (Result.isFailure(decodeObject(value))) return undefined
	const decoded = decodeKindField(value)
	const kind = Result.isFailure(decoded) ? undefined : decoded.success.kind
	if (Arr.some(WIDGET_DATA_SOURCE_KINDS, (known) => known === kind)) return undefined
	return `${kind === undefined ? "The data source has no `kind`" : `Unknown data-source kind ${stringifyJson(kind)}`}. Valid shapes: ${DATA_SOURCE_VARIANTS}.`
}

/** The same hint, one level in: a whole widget whose `dataSource` is the v2 shape. */
const decodeWidgetDataSourceField = Schema.decodeUnknownResult(Schema.Struct({ dataSource: Schema.Unknown }))

export const legacyWidgetDataSourceHint = (value: unknown): string | undefined => {
	const decoded = decodeWidgetDataSourceField(value)
	if (Result.isSuccess(decoded)) return dataSourceKindHint(decoded.success.dataSource)
	// The oldest shape put `endpoint`/`params` on the widget itself, with no `dataSource` at all.
	const legacy = legacyDataSourceHint(value)
	return legacy === undefined
		? undefined
		: `The widget has no \`dataSource\`; its \`endpoint\` sits on the widget itself. ${legacy}`
}

/** `data_source_json`: a v3 data source, with the v2 shape rejected by name. */
export const dataSourceJson = (description: string) =>
	jsonText(WidgetDataSourceSchema, description, dataSourceKindHint)

export const optionalDataSourceJson = (description: string) =>
	optionalJsonText(WidgetDataSourceSchema, description, dataSourceKindHint)

/** `widget_json`: one whole widget. */
export const widgetJson = (description: string) =>
	jsonText(DashboardWidgetSchema, description, legacyWidgetDataSourceHint)

export const optionalWidgetJson = (description: string) =>
	optionalJsonText(DashboardWidgetSchema, description, legacyWidgetDataSourceHint)

/** The {@link DashboardRow} every dashboard tool reports. */
export const toDashboardRow = (dashboard: DashboardDocument): typeof DashboardRow.Type => ({
	id: dashboard.id,
	publicId: encodePublicId(PublicIdPrefixes.dashboard, dashboard.id),
	name: dashboard.name,
	...(dashboard.description === undefined ? undefined : { description: dashboard.description }),
	...(dashboard.tags === undefined ? undefined : { tags: [...dashboard.tags] }),
	widgetCount: dashboard.widgets.length,
	createdAt: dashboard.createdAt,
	updatedAt: dashboard.updatedAt,
})

export const dashboardNotFound = (dashboardId: string) =>
	new McpInvalidInputError({
		message: `Dashboard not found: ${dashboardId}. Use list_dashboards to find available dashboard IDs.`,
		parameter: "dashboard_id",
	})

type DashboardServiceError =
	| DashboardNotFoundError
	| DashboardValidationError
	| DashboardPersistenceError
	| DashboardStoredConfigInvalidError
	| DashboardConcurrencyError

/**
 * Persistence failures as MCP errors: a missing or rejected document is the caller's to fix, the rest
 * are ours. A refused raw SQL write passes through.
 */
export const toMcpDashboardError =
	(tool: string) =>
	(
		error: DashboardServiceError | McpAuthInvalidError,
	): McpInvalidInputError | McpQueryError | McpAuthInvalidError => {
		switch (error._tag) {
			case "@maple/mcp/errors/McpAuthInvalidError":
				return error
			case "@maple/http/errors/DashboardNotFoundError":
				return dashboardNotFound(error.dashboardId)
			case "@maple/http/errors/DashboardValidationError":
				return new McpInvalidInputError({
					message:
						error.details.length === 0
							? error.message
							: `${error.message}\n- ${Arr.join(error.details, "\n- ")}`,
				})
			default:
				return new McpQueryError({ message: error.message, pipeName: tool, cause: error })
		}
	}

/**
 * Raw SQL on a dashboard runs as the org on every read of it, so writing SQL the board did not
 * already have needs `query:sql`.
 */
export const requireRawSqlPermission = (
	permissions: Policy.Grants,
	before: ReadonlyArray<WidgetDataSources>,
	after: ReadonlyArray<WidgetDataSources>,
): Effect.Effect<void, McpAuthInvalidError> =>
	addsRawSql(before, after)
		? Policy.check(
				permissions,
				"query:sql",
				(denial) =>
					new McpAuthInvalidError({ message: denial.message, reason: "insufficient_permission" }),
			)
		: Effect.void

export const generateWidgetId = (): string => randomUUID()

/**
 * Default grid size per visualization type — the same table the web store reads,
 * so an MCP-added widget matches what the "Add widget" UI would produce. A gauge
 * is the one deliberate difference: agents get the narrow tile.
 */
export const defaultSizeForVisualization = (visualization: string): { w: number; h: number } => {
	const { w, h } = defaultWidgetLayout(visualization)
	return { w: widgetTypeByVisualization(visualization)?.mcpWidth ?? w, h }
}

/**
 * Grid size by panel type.
 *
 * The `visualization` variant above cannot tell a bar from a line (both persist
 * as `"chart"`), and more importantly `widgetTypeByVisualization("chart")`
 * resolves to `line`, so any per-type `mcpWidth` on a chart-family panel would
 * be lost. Callers that have resolved a panel type should use this.
 */
export const defaultSizeForPanelType = (panelType: PanelType): { w: number; h: number } => {
	const meta = WIDGET_TYPES[panelType]
	return { w: meta.mcpWidth ?? meta.defaultLayout.w, h: meta.defaultLayout.h }
}

/**
 * Auto-layout is the shared `findNextPosition` from `@maple/widgets`, so a
 * widget an agent adds lands exactly where the "Add widget" button would put it.
 */
export { findNextPosition as findNextWidgetPosition }

/** One dashboard of the tenant's org by id; a malformed id is the same not-found as a missing one. */
export const loadDashboard = Effect.fn("McpDashboardMutations.loadDashboard")(function* (
	dashboardId: string,
	tool: string,
) {
	const tenant = yield* CurrentMcpTenant
	const persistence = yield* DashboardPersistenceService
	const id = yield* decodeDashboardId(dashboardId).pipe(
		Effect.mapError(() => dashboardNotFound(dashboardId)),
	)
	return yield* persistence
		.get(tenant.orgId, id)
		.pipe(
			Effect.mapBoth({ onSuccess: (stored) => stored.document, onFailure: toMcpDashboardError(tool) }),
		)
})

/**
 * Shared workflow: resolve tenant, load dashboard by id, run a pure transform
 * over its widgets, and persist the result. The transform receives the
 * existing widgets and should return the new widget array; any other change
 * (rename, description, etc.) should stay on the dedicated `update_dashboard`
 * tool.
 *
 * Concurrency: delegates to `persistence.mutate`, which uses a compare-and-swap
 * on `dashboards.version`. If a concurrent writer (another MCP call or web
 * edit) lands between our read and write the transform is re-applied on top
 * of the new state and retried. After exhausting the retry budget the caller
 * receives a `DashboardConcurrencyError` (mapped here to `McpQueryError`),
 * which is preferable to a silent lost update.
 */
/**
 * Shared CAS workflow returning both the persisted dashboard and a typed value
 * computed inside the transform (for example, render warnings or repair state)
 * so callers do not need a side-channel `Ref` across retries.
 */
export const withDashboardMutationResult = Effect.fn("McpDashboardMutations.withDashboardMutationResult")(
	function* <A>(
		dashboardId: string,
		tool: string,
		transform: (
			existingWidgets: ReadonlyArray<DashboardWidget>,
			existingDashboard: DashboardDocument,
		) => Effect.Effect<
			{ readonly widgets: ReadonlyArray<DashboardWidget>; readonly result: A },
			McpInvalidInputError | McpAuthInvalidError
		>,
	) {
		const tenant = yield* CurrentMcpTenant
		const persistence = yield* DashboardPersistenceService

		const dashboardIdBranded = yield* decodeDashboardId(dashboardId).pipe(
			Effect.mapError(
				() =>
					new McpInvalidInputError({
						message: `Invalid dashboard_id: ${dashboardId}. Use list_dashboards to find available dashboard IDs.`,
						parameter: "dashboard_id",
					}),
			),
		)

		const captured = yield* Ref.make(Option.none<A>())
		const dashboard = yield* persistence
			.mutate(tenant.orgId, tenant.userId, dashboardIdBranded, (existing) =>
				Effect.gen(function* () {
					const { widgets: nextWidgets, result } = yield* transform(existing.widgets, existing)
					yield* requireRawSqlPermission(tenant.permissions, existing.widgets, nextWidgets)
					yield* Ref.set(captured, Option.some(result))
					const nowMillis = yield* Clock.currentTimeMillis
					const now = decodeIsoDateTimeString(DateTime.formatIso(DateTime.makeUnsafe(nowMillis)))

					// Everything but the widgets and `updatedAt` is carried forward
					// wholesale. Naming the fields here is exactly what used to drop
					// `sections`, `variables` and `refreshIntervalSeconds` from every
					// dashboard an agent touched.
					return withWidgets(existing, nextWidgets, now)
				}),
			)
			.pipe(
				Effect.mapBoth({
					onSuccess: (stored) => stored.document,
					onFailure: (error) =>
						Schema.is(McpInvalidInputError)(error) ? error : toMcpDashboardError(tool)(error),
				}),
			)

		// oxlint-disable-next-line maple/no-effect-or-die -- `mutate` only succeeds after `transform` runs and fills `captured`
		const result = yield* Ref.get(captured).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie)
		return { dashboard, result }
	},
)

export const withDashboardMutation = Effect.fn("McpDashboardMutations.withDashboardMutation")(function* (
	dashboardId: string,
	tool: string,
	transform: (
		existingWidgets: ReadonlyArray<DashboardWidget>,
		existingDashboard: DashboardDocument,
	) => Effect.Effect<ReadonlyArray<DashboardWidget>, McpInvalidInputError | McpAuthInvalidError>,
) {
	const { dashboard } = yield* withDashboardMutationResult(dashboardId, tool, (widgets, existing) =>
		Effect.map(transform(widgets, existing), (nextWidgets) => ({
			widgets: nextWidgets,
			result: undefined,
		})),
	)
	return dashboard
})
