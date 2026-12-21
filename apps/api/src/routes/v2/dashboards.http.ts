import { HttpApiBuilder } from "effect/http-api"
import {
	CurrentTenant,
	DashboardDocument,
	DashboardTemplateMetadata,
	DashboardTemplateNotFoundError,
	IsoDateTimeString,
	ShareWidgetNotFoundError,
	PortableDashboardDocument,
} from "@maple/domain/http"
import {
	encodePublicId,
	MapleApiV2,
	LIST_LIMIT_DEFAULT,
	missingReadScopes,
	paginateArray,
	PublicIdPrefixes,
	TELEMETRY_READ_FAMILIES,
	V2InsufficientPermissions,
	V2InsufficientScope,
	V2ParameterInvalid,
	V2ParameterMissing,
	V2ResponseSchemaFailure,
	V2TimeRangeInvalid,
	v2WidgetsFromStored,
} from "@maple/domain/http/v2"
import type {
	V2Dashboard,
	V2DashboardCreateParams,
	V2DashboardMutation,
	V2DashboardShare,
	V2DashboardShareParams,
	V2DashboardTemplate,
	V2DashboardUpdateParams,
	V2DashboardVersion,
	V2DashboardVersionDetail,
	V2DashboardWidgetDataOutcome,
} from "@maple/domain/http/v2"
import type { DashboardShare, ShareWidgetDataOutcome } from "@maple/domain/http"
import { DashboardId } from "@maple/primitives"
import { Clock, DateTime, Effect, Option, Ref, Result, Schema, Array as Arr } from "effect"
import { Base64Url } from "effect/encoding"
import { recordRenderedFailure } from "@maple/backend-platform/http/rendered-failure"
import { resolveTimeRangeWindow } from "@maple/query-engine"
import { addsRawSql, holdsRawSql } from "@maple/widgets/dashboard"
import * as Policy from "@maple/domain/policy"
import {
	getTemplate,
	listTemplateMetadata,
	unspellableTemplateParameters,
	unspellableTemplateParametersMessage,
} from "@maple/dashboard-templates"
import type { TemplateParameterValues } from "@maple/dashboard-templates"
import { auditDiff } from "@/routes/v2/audit-changes"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import {
	DashboardPersistenceService,
	type DashboardPageCursor,
	type StoredDashboard,
} from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { timestampMs } from "@maple/backend-platform/time"
import { DashboardWidgetDataService } from "@maple/backend-observability/dashboards/DashboardWidgetDataService"
import { convertPersesDashboardToPortable } from "@maple/backend-observability/dashboards/perses-dashboard-import"
import { convertGrafanaDashboardToPortable } from "@maple/backend-observability/dashboards/grafana-dashboard-import"

const canReadTelemetry = (scopes: ReadonlyArray<string> | undefined) =>
	missingReadScopes(scopes, TELEMETRY_READ_FAMILIES).length === 0

/**
 * A share link serves the board's telemetry to whoever holds it, so a scoped
 * key must be able to read that telemetry itself to mint or rotate one.
 */
const requireShareableScopes = (scopes: ReadonlyArray<string> | undefined) =>
	canReadTelemetry(scopes)
		? Effect.void
		: Effect.fail(
				V2InsufficientPermissions.make(
					'Sharing a dashboard requires the "traces:read", "logs:read" and "metrics:read" scopes, because the link serves its telemetry.',
				),
			)

type DashboardWidgets = DashboardDocument["widgets"]

/**
 * Raw SQL runs as the org on every read of the board, share links included, so a caller that could
 * not run it may only keep SQL the board already had, never add or change it: a key needs the
 * telemetry read scopes, and its holder `query:sql`.
 */
const requireRawSqlAccess = (
	tenant: Pick<CurrentTenant.TenantSchema, "scopes" | "permissions">,
	before: DashboardWidgets,
	after: DashboardWidgets,
): Effect.Effect<
	void,
	ReturnType<typeof V2InsufficientScope.make> | ReturnType<typeof V2InsufficientPermissions.make>
> => {
	if (!addsRawSql(before, after)) return Effect.void
	if (!canReadTelemetry(tenant.scopes)) {
		return Effect.fail(
			V2InsufficientScope.make(
				'Saving raw SQL on a dashboard requires the "traces:read", "logs:read" and "metrics:read" scopes, because the SQL runs with access to that telemetry.',
			),
		)
	}
	return Policy.check(tenant.permissions, "query:sql", (denial) =>
		V2InsufficientPermissions.make(denial.message),
	)
}

/**
 * A share link runs the board's raw SQL for whoever opens it, so sharing a board (or a widget) that
 * holds raw SQL needs `query:sql`, as running it would.
 */
const requireRawSqlToShare = (
	permissions: Policy.Grants,
	widgets: DashboardWidgets,
	widgetId: string | null,
): Effect.Effect<void, ReturnType<typeof V2InsufficientPermissions.make>> => {
	const shared = widgetId === null ? widgets : Arr.filter(widgets, (widget) => widget.id === widgetId)
	return holdsRawSql(shared)
		? Policy.check(permissions, "query:sql", (denial) => V2InsufficientPermissions.make(denial.message))
		: Effect.void
}

// A stored widget the wire cannot carry: the same 500 the response encode answered before.
const toV2Widgets = (widgets: DashboardDocument["widgets"]) =>
	v2WidgetsFromStored(widgets).pipe(
		Effect.catchTag("SchemaError", (error) =>
			recordRenderedFailure({
				group: "dashboards",
				operation: "toV2Widgets",
				errorType: "@maple/api/routes/v2/V2ResponseSchemaError/StoredWidgets",
				summary: "Stored dashboard widgets failed the v2 widget schema",
				message: error.message,
				status: 500,
				cause: error,
			}).pipe(Effect.andThen(Effect.fail(V2ResponseSchemaFailure.make()))),
		),
	)

const snapshotOf = (
	dashboard: DashboardDocument,
	widgets: V2DashboardVersionDetail["snapshot"]["widgets"],
): V2DashboardVersionDetail["snapshot"] => ({
	id: dashboard.id,
	object: "dashboard",
	name: dashboard.name,
	description: dashboard.description ?? null,
	tags: dashboard.tags ?? [],
	timeRange: dashboard.timeRange,
	widgets,
	sections: dashboard.sections ?? [],
	variables: dashboard.variables ?? [],
	refreshIntervalSeconds: dashboard.refreshIntervalSeconds ?? null,
	...Option.match(Option.fromUndefinedOr(dashboard.importReport), {
		onNone: () => undefined,
		onSome: (importReport) => ({ importReport }),
	}),
	createdAt: dashboard.createdAt,
	updatedAt: dashboard.updatedAt,
})

const toV2DashboardSnapshot = (dashboard: DashboardDocument) =>
	Effect.map(toV2Widgets(dashboard.widgets), (widgets) => snapshotOf(dashboard, widgets))

/** For the audit diff only: a refused widget fails without recording a 500, and the caller drops the diff. */
const toV2AuditSnapshot = (dashboard: DashboardDocument) =>
	Effect.map(v2WidgetsFromStored(dashboard.widgets), (widgets) => snapshotOf(dashboard, widgets))

const toV2Dashboard = (stored: StoredDashboard) =>
	Effect.map(toV2DashboardSnapshot(stored.document), (snapshot): V2Dashboard => ({
		...snapshot,
		version: stored.version,
	}))

/** The token is a credential for the board's telemetry, so only a caller that could mint the link sees it. */
const toV2DashboardShare =
	(scopes: ReadonlyArray<string> | undefined) =>
	(share: DashboardShare): V2DashboardShare => ({
		id: share.id,
		object: "dashboard_share",
		dashboardId: share.dashboardId,
		...Option.match(Option.fromUndefinedOr(share.widgetId), {
			onNone: () => undefined,
			onSome: (widgetId) => ({ widgetId }),
		}),
		mode: share.mode,
		...(canReadTelemetry(scopes) ? { token: share.token } : undefined),
		tokenSuffix: share.tokenSuffix,
		createdAt: share.createdAt,
		updatedAt: share.updatedAt,
		...Option.match(Option.fromUndefinedOr(share.expiresAt), {
			onNone: () => undefined,
			onSome: (expiresAt) => ({ expiresAt }),
		}),
	})

const toV2WidgetDataOutcome = (outcome: ShareWidgetDataOutcome): V2DashboardWidgetDataOutcome =>
	outcome.ok
		? {
				widget_id: outcome.widgetId,
				ok: true,
				data: outcome.data,
				...Option.match(Option.fromUndefinedOr(outcome.narrowedToSeconds), {
					onNone: () => undefined,
					onSome: (narrowedToSeconds) => ({ narrowed_to_seconds: narrowedToSeconds }),
				}),
			}
		: { widget_id: outcome.widgetId, ok: false, reason: outcome.reason, message: outcome.message }

const toV2DashboardMutation = (stored: StoredDashboard) =>
	Effect.map(toV2Dashboard(stored), (dashboard): V2DashboardMutation => ({
		...dashboard,
		...Option.match(Option.fromUndefinedOr(stored.document.txid), {
			onNone: () => undefined,
			onSome: (txid) => ({ txid }),
		}),
	}))

const toV2Version = (version: {
	readonly id: V2DashboardVersion["id"]
	readonly dashboardId: V2DashboardVersion["dashboardId"]
	readonly versionNumber: number
	readonly changeKind: V2DashboardVersion["changeKind"]
	readonly changeSummary: string | null
	readonly sourceVersionId: V2DashboardVersion["sourceVersionId"]
	readonly createdAt: V2DashboardVersion["createdAt"]
	readonly createdBy: V2DashboardVersion["createdBy"]
}): V2DashboardVersion => ({
	...version,
	object: "dashboard_version",
})

const toV2VersionDetail = (
	version: Parameters<typeof toV2Version>[0] & {
		readonly snapshot: DashboardDocument
	},
) =>
	Effect.map(toV2DashboardSnapshot(version.snapshot), (snapshot): V2DashboardVersionDetail => ({
		...toV2Version(version),
		snapshot,
	}))

const toV2Template = (template: DashboardTemplateMetadata): V2DashboardTemplate => ({
	...template,
	object: "dashboard_template",
})

const asIsoDateTime = Schema.decodeUnknownSync(IsoDateTimeString)

const toInternalTimeRange = (
	range: NonNullable<V2DashboardCreateParams["timeRange"]>,
): PortableDashboardDocument["timeRange"] =>
	range.type === "relative"
		? range
		: {
				type: "absolute",
				startTime: asIsoDateTime(range.startTime),
				endTime: asIsoDateTime(range.endTime),
			}

/**
 * A widget may pin its own window; its ISO strings need the same branding the
 * dashboard-level range gets. Destructured rather than spread-and-overwrite so
 * an unpinned widget arrives without the `optionalKey` at all.
 */
const toInternalWidgets = (
	widgets: NonNullable<V2DashboardCreateParams["widgets"]>,
): DashboardDocument["widgets"] =>
	Arr.map(widgets, (widget) => {
		const { timeRange, ...rest } = widget
		return timeRange ? { ...rest, timeRange: toInternalTimeRange(timeRange) } : rest
	})

const toPortable = (payload: V2DashboardCreateParams): PortableDashboardDocument =>
	new PortableDashboardDocument({
		name: payload.name,
		...(payload.description !== undefined && payload.description !== null
			? { description: payload.description }
			: undefined),
		...Option.match(Option.fromUndefinedOr(payload.tags), {
			onNone: () => undefined,
			onSome: (tags) => ({ tags }),
		}),
		timeRange:
			payload.timeRange === undefined
				? { type: "relative", value: "12h" }
				: toInternalTimeRange(payload.timeRange),
		widgets: toInternalWidgets(payload.widgets ?? []),
		...Option.match(Option.fromUndefinedOr(payload.sections), {
			onNone: () => undefined,
			onSome: (sections) => ({ sections }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.variables), {
			onNone: () => undefined,
			onSome: (variables) => ({ variables }),
		}),
		...(payload.refreshIntervalSeconds !== undefined && payload.refreshIntervalSeconds !== null
			? {
					refreshIntervalSeconds: payload.refreshIntervalSeconds,
				}
			: undefined),
	})

const applyUpdate = (
	current: DashboardDocument,
	payload: V2DashboardUpdateParams,
	updatedAt: IsoDateTimeString,
): DashboardDocument => {
	const description =
		payload.description === undefined ? current.description : (payload.description ?? undefined)
	const tags = payload.tags === undefined ? current.tags : payload.tags
	const sections = payload.sections === undefined ? current.sections : payload.sections
	const variables = payload.variables === undefined ? current.variables : payload.variables
	// `null` clears the cadence (off); an omitted key retains it — same contract as
	// `description`.
	const refreshIntervalSeconds =
		payload.refreshIntervalSeconds === undefined
			? current.refreshIntervalSeconds
			: (payload.refreshIntervalSeconds ?? undefined)
	// Kept across unrelated edits; only an explicit `null` (the board's Dismiss) removes it.
	const importReport =
		payload.importReport === undefined ? current.importReport : (payload.importReport ?? undefined)

	return new DashboardDocument({
		id: current.id,
		name: payload.name ?? current.name,
		...Option.match(Option.fromUndefinedOr(description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		...Option.match(Option.fromUndefinedOr(tags), {
			onNone: () => undefined,
			onSome: (tags) => ({ tags }),
		}),
		timeRange:
			payload.timeRange === undefined ? current.timeRange : toInternalTimeRange(payload.timeRange),
		widgets: payload.widgets ? toInternalWidgets(payload.widgets) : current.widgets,
		...Option.match(Option.fromUndefinedOr(sections), {
			onNone: () => undefined,
			onSome: (sections) => ({ sections }),
		}),
		...Option.match(Option.fromUndefinedOr(variables), {
			onNone: () => undefined,
			onSome: (variables) => ({ variables }),
		}),
		...Option.match(Option.fromUndefinedOr(refreshIntervalSeconds), {
			onNone: () => undefined,
			onSome: (refreshIntervalSeconds) => ({ refreshIntervalSeconds }),
		}),
		...Option.match(Option.fromUndefinedOr(importReport), {
			onNone: () => undefined,
			onSome: (importReport) => ({ importReport }),
		}),
		createdAt: current.createdAt,
		updatedAt,
	})
}

/** Update-payload fields diffable through the wire shape; layout blobs get summarized. */
// The import report is not audited: dismissing it is not a configuration change.
const dashboardAuditDiff = auditDiff<
	Exclude<keyof V2DashboardUpdateParams & keyof V2Dashboard, "importReport">
>({
	fields: [
		"name",
		"description",
		"tags",
		"timeRange",
		"widgets",
		"sections",
		"variables",
		"refreshIntervalSeconds",
	],
	// Layout arrays are config blobs — audit that they changed, not their bodies.
	summarize: { widgets: "<updated>", sections: "<updated>", variables: "<updated>" },
})

// Keyset over (updatedAt, id), so a board saved while a client pages cannot shift a later page.
const DASHBOARD_CURSOR = /^dsh_([0-9a-z]+)_([A-Za-z0-9_-]+)$/
const decodeDashboardIdOption = Schema.decodeUnknownOption(DashboardId)

const encodeDashboardCursor = (cursor: DashboardPageCursor): string =>
	`dsh_${cursor.updatedAt.toString(36)}_${Base64Url.encode(cursor.id)}`

const decodeDashboardCursor = (cursor: string | undefined) => {
	if (cursor === undefined) return Effect.undefined
	const invalid = Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }))
	const [, rawUpdatedAt, rawId] = DASHBOARD_CURSOR.exec(cursor) ?? []
	if (rawUpdatedAt === undefined || rawId === undefined) return invalid
	const updatedAt = Number.parseInt(rawUpdatedAt, 36)
	const id = Option.flatMap(Result.getSuccess(Base64Url.decodeString(rawId)), decodeDashboardIdOption)
	return Number.isSafeInteger(updatedAt) && Option.isSome(id)
		? Effect.succeed<DashboardPageCursor | undefined>({ updatedAt, id: id.value })
		: invalid
}

const encodeVersionCursor = (versionNumber: number): string => `ver_${versionNumber.toString(36)}`

const decodeVersionCursor = (cursor: string): number | null => {
	const match = /^ver_([0-9a-z]+)$/.exec(cursor)
	if (match === null) return null
	const version = Number.parseInt(match[1] ?? "", 36)
	return Number.isSafeInteger(version) && version > 0 ? version : null
}

export const HttpV2DashboardsLive = HttpApiBuilder.group(MapleApiV2, "dashboards", (handlers) =>
	Effect.gen(function* () {
		const persistence = yield* DashboardPersistenceService
		const shares = yield* SharedDashboardService
		const widgetData = yield* DashboardWidgetDataService

		// An imported board is created like any other, with its source on the audit row.
		const createImported = Effect.fn("HttpV2Dashboards.createImported")(function* (
			portable: PortableDashboardDocument,
			source: "perses_import" | "grafana_import",
		) {
			const tenant = yield* CurrentTenant.Context
			yield* requireRawSqlAccess(tenant, [], portable.widgets)
			const stored = yield* persistence.create(tenant.orgId, tenant.userId, portable)
			yield* recordHttpAudit("dashboard.created", {
				resourceId: stored.document.id,
				metadata: { name: stored.document.name, source },
			})
			return yield* toV2DashboardMutation(stored)
		})

		// Share management.
		//
		// A share is scoped to a whole dashboard (`widgetId` null) or to one widget.
		// The two are independent links with their own tokens, modes and revocation,
		// so a public chart embed survives its board being flipped to org-only or
		// unshared entirely. That independence is a property of the rows, not of the
		// code paths: the two sets of endpoints differ only in the scope they pass,
		// so they run the same four operations rather than a parallel copy of each
		// that could drift.
		const openScope = Effect.fn("HttpV2Dashboards.openShareScope")(function* (
			dashboardId: DashboardId,
			widgetId: string | null,
		) {
			// Loading the dashboard is the check every share operation needs first:
			// one aimed at a board belonging to another org — or to no one — fails as
			// `DashboardNotFoundError` before it can touch a share row. The share
			// table's own queries are org-scoped too, so this is the outer of two
			// checks, not the only one.
			const tenant = yield* CurrentTenant.Context
			const { document: dashboard } = yield* persistence.get(tenant.orgId, dashboardId)
			return { tenant, dashboard, scope: { dashboardId, widgetId } }
		})

		/**
		 * One log line per share mutation, with the scope in the annotations rather
		 * than in the message — so "every share event for this dashboard" is one
		 * query whether the link was board-wide or per-widget.
		 */
		const logShare = (
			event: string,
			context: Effect.Success<ReturnType<typeof openScope>>,
			fields: Record<string, unknown>,
		) => {
			const baseAnnotations = {
				orgId: context.tenant.orgId,
				"tenant.userId": context.tenant.userId,
				"maple.dashboard.id": context.scope.dashboardId,
				...fields,
			}
			const annotations =
				context.scope.widgetId === null
					? baseAnnotations
					: { ...baseAnnotations, "maple.widget.id": context.scope.widgetId }

			return Effect.logInfo(event).pipe(
				// Keys match the span attributes the share service sets, so a log and
				// a span for the same event join on the same names rather than needing
				// two vocabularies.
				Effect.annotateLogs(annotations),
			)
		}

		const retrieveShare = (dashboardId: DashboardId, widgetId: string | null) =>
			Effect.gen(function* () {
				const context = yield* openScope(dashboardId, widgetId)
				const share = yield* shares.get(context.tenant.orgId, context.scope)

				return Option.match(share, {
					onNone: () => null,
					onSome: toV2DashboardShare(context.tenant.scopes),
				})
			})

		/**
		 * Takes the opened scope rather than an id, so the widget-scoped caller can
		 * run its existence check on the already-loaded dashboard first. Keeping
		 * that check out here is also what keeps `ShareWidgetNotFoundError` off the
		 * board-wide endpoint's error channel, where it could never occur.
		 */
		const upsertShareIn = (
			context: Effect.Success<ReturnType<typeof openScope>>,
			params: V2DashboardShareParams,
		) =>
			Effect.gen(function* () {
				yield* requireShareableScopes(context.tenant.scopes)
				yield* requireRawSqlToShare(
					context.tenant.permissions,
					context.dashboard.widgets,
					context.scope.widgetId,
				)
				const created = yield* shares.upsert(
					context.tenant.orgId,
					context.tenant.userId,
					context.scope,
					params.mode,
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(params.expiresAt), (expiresAt) =>
							expiresAt === null ? null : timestampMs(expiresAt),
						),
					),
				)

				yield* logShare("dashboard share upserted", context, {
					"maple.share.id": created.id,
					mode: created.mode,
				})
				yield* recordHttpAudit("dashboard_share.created", {
					resourceId: created.id,
					metadata: {
						mode: created.mode,
						...Option.match(Option.fromUndefinedOr(created.expiresAt), {
							onNone: () => undefined,
							onSome: (expiresAt) => ({ expires_at: expiresAt }),
						}),
						dashboard_id: encodePublicId(PublicIdPrefixes.dashboard, context.scope.dashboardId),
						...(context.scope.widgetId === null
							? undefined
							: { widget_id: context.scope.widgetId }),
					},
				})

				return toV2DashboardShare(context.tenant.scopes)(created)
			})

		const rotateShare = (dashboardId: DashboardId, widgetId: string | null) =>
			Effect.gen(function* () {
				const context = yield* openScope(dashboardId, widgetId)
				yield* requireShareableScopes(context.tenant.scopes)
				yield* requireRawSqlToShare(
					context.tenant.permissions,
					context.dashboard.widgets,
					context.scope.widgetId,
				)
				const rotated = yield* shares.rotate(
					context.tenant.orgId,
					context.tenant.userId,
					context.scope,
				)

				yield* logShare("dashboard share rotated", context, { "maple.share.id": rotated.id })
				// Security event: rotation invalidates the previous public share token.
				yield* recordHttpAudit("dashboard_share.rotated", {
					resourceId: rotated.id,
					metadata: {
						dashboard_id: encodePublicId(PublicIdPrefixes.dashboard, dashboardId),
						...(widgetId === null ? undefined : { widget_id: widgetId }),
					},
				})

				return toV2DashboardShare(context.tenant.scopes)(rotated)
			})

		const revokeShare = (dashboardId: DashboardId, widgetId: string | null) =>
			Effect.gen(function* () {
				const context = yield* openScope(dashboardId, widgetId)
				const tombstone = yield* shares.revoke(
					context.tenant.orgId,
					context.tenant.userId,
					context.scope,
				)

				yield* logShare("dashboard share revoked", context, { hadLiveShare: tombstone.revoked })
				if (tombstone.revoked) {
					yield* recordHttpAudit("dashboard_share.deleted", {
						metadata: {
							dashboard_id: encodePublicId(PublicIdPrefixes.dashboard, dashboardId),
							...(widgetId === null ? undefined : { widget_id: widgetId }),
						},
					})
				}

				// `deleted: true` regardless of whether a live share existed: "stop
				// sharing" is a statement about the end state, and the dialog must be
				// able to call it without checking first.
				return {
					dashboardId,
					object: "dashboard_share" as const,
					deleted: true as const,
				}
			})

		return (
			handlers
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const after = yield* decodeDashboardCursor(query.cursor)
						const page = yield* persistence.listPage(tenant.orgId, {
							limit: query.limit ?? LIST_LIMIT_DEFAULT,
							...Option.match(Option.fromUndefinedOr(after), {
								onNone: () => undefined,
								onSome: (after) => ({ after }),
							}),
						})

						return {
							object: "list" as const,
							data: yield* Effect.forEach(page.dashboards, toV2Dashboard),
							has_more: page.next !== null,
							next_cursor: page.next === null ? null : encodeDashboardCursor(page.next),
						}
					}),
				)
				.handle("retrieve", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const stored = yield* persistence.get(tenant.orgId, params.id)

						return yield* toV2Dashboard(stored)
					}),
				)
				.handle("widgetData", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const { document } = yield* persistence.get(tenant.orgId, params.id)
						// Relative ranges resolve and snap the way the web dashboard's picker does.
						const nowMs = yield* Clock.currentTimeMillis
						const window = resolveTimeRangeWindow(payload.time_range, { nowMs })
						if (window === null) {
							return yield* V2TimeRangeInvalid.make("time_range could not be resolved.", {
								param: "time_range",
							})
						}
						const { results, variables } = yield* widgetData
							.resolveBatch(tenant.orgId, document, {
								requests: Arr.map(payload.requests, (request) => ({
									widgetId: request.widget_id,
									source: request.source ?? "primary",
									...Option.match(Option.fromUndefinedOr(request.max_data_points), {
										onNone: () => undefined,
										onSome: (max_data_points) => ({ maxDataPoints: max_data_points }),
									}),
								})),
								window,
								variableValues: payload.variable_values ?? {},
								// Per widget: a key reads only the tiles whose telemetry it could query.
								canRead: (family) => missingReadScopes(tenant.scopes, [family]).length === 0,
								canRunRawSql: Policy.can(tenant.permissions, "query:sql"),
							})
							.pipe(
								Effect.catchTags({
									"@maple/http/errors/ShareRangeInvalidError": (error) =>
										Effect.fail(
											V2TimeRangeInvalid.make(error.message, { param: "time_range" }),
										),
									"@maple/http/errors/ShareVariableInvalidError": (error) =>
										Effect.fail(
											V2ParameterInvalid.make(
												`Value not allowed for dashboard variable '${error.variableName}'.`,
												{ param: "variable_values" },
											),
										),
								}),
							)

						return {
							object: "dashboard_widget_data" as const,
							results: Arr.map(results, toV2WidgetDataOutcome),
							variables,
						}
					}),
				)
				.handle("create", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const portable = toPortable(payload)
						yield* requireRawSqlAccess(tenant, [], portable.widgets)
						const stored = yield* persistence.create(tenant.orgId, tenant.userId, portable)
						const dashboard = stored.document
						yield* recordHttpAudit("dashboard.created", {
							resourceId: dashboard.id,
							metadata: { name: dashboard.name },
						})

						return yield* toV2DashboardMutation(stored)
					}),
				)
				.handle("update", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const now = yield* Clock.currentTimeMillis
						const updatedAt = asIsoDateTime(DateTime.formatIso(DateTime.makeUnsafe(now)))
						// Capture the pre-state the mutate callback already reads, for the diff.
						const previous = yield* Ref.make(Option.none<DashboardDocument>())
						const stored = yield* persistence.mutate(
							tenant.orgId,
							tenant.userId,
							params.id,
							(current) => {
								const next = applyUpdate(current, payload, updatedAt)
								return Ref.set(previous, Option.some(current)).pipe(
									Effect.andThen(
										requireRawSqlAccess(tenant, current.widgets, next.widgets),
									),
									Effect.as(next),
								)
							},
							Option.getOrUndefined(
								Option.map(
									Option.fromUndefinedOr(payload.expectedVersion),
									(expectedVersion) => ({ expectedVersion }),
								),
							),
						)
						const dashboard = stored.document
						const previousDashboard = yield* Ref.get(previous)
						const changes = yield* Option.match(previousDashboard, {
							onNone: () => Effect.undefined,
							onSome: (before) =>
								Effect.all([toV2AuditSnapshot(before), toV2AuditSnapshot(dashboard)]).pipe(
									Effect.map(([beforeSnapshot, afterSnapshot]) =>
										dashboardAuditDiff(payload, beforeSnapshot, afterSnapshot),
									),
									// The write has committed: a stored widget the v2 shape rejects drops the diff,
									// never the audit row or the response.
									Effect.tapError((error) =>
										Effect.logWarning("Dashboard audit diff skipped").pipe(
											Effect.annotateLogs({
												"error.type": error._tag,
												dashboardId: dashboard.id,
											}),
										),
									),
									Effect.orElseSucceed(() => undefined),
								),
						})
						yield* recordHttpAudit("dashboard.updated", {
							resourceId: dashboard.id,
							changes,
							metadata: { name: dashboard.name },
						})

						return yield* toV2DashboardMutation(stored)
					}),
				)
				.handle("delete", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const deleted = yield* persistence.delete(tenant.orgId, params.id)
						yield* recordHttpAudit("dashboard.deleted", {
							resourceId: deleted.id,
						})

						return {
							id: deleted.id,
							object: "dashboard" as const,
							deleted: true as const,
							...Option.match(Option.fromUndefinedOr(deleted.txid), {
								onNone: () => undefined,
								onSome: (txid) => ({ txid }),
							}),
						}
					}),
				)
				.handle("importPerses", ({ payload }) =>
					Effect.flatMap(convertPersesDashboardToPortable(payload.dashboard), (converted) =>
						createImported(converted.dashboard, "perses_import").pipe(
							Effect.map((dashboard) => ({
								object: "dashboard_import" as const,
								dashboard,
								warnings: [...converted.warnings],
							})),
						),
					),
				)
				.handle("importGrafana", ({ payload }) =>
					Effect.flatMap(convertGrafanaDashboardToPortable(payload.dashboard), (converted) =>
						createImported(converted.dashboard, "grafana_import").pipe(
							Effect.map((dashboard) => ({
								object: "dashboard_import" as const,
								dashboard,
								warnings: [...converted.warnings],
								stats: converted.stats,
							})),
						),
					),
				)
				.handle("listVersions", ({ params, query }) =>
					Effect.gen(function* () {
						const before = Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(query.cursor), decodeVersionCursor),
						)
						if (query.cursor !== undefined && before === null) {
							return yield* V2ParameterInvalid.make("Invalid dashboard version cursor", {
								param: "cursor",
							})
						}
						const tenant = yield* CurrentTenant.Context
						const response = yield* persistence.listVersions(tenant.orgId, params.id, {
							limit: query.limit ?? LIST_LIMIT_DEFAULT,
							...(before !== undefined && before !== null ? { before } : undefined),
						})

						const data = Arr.map(response.versions, toV2Version)
						const lastVersion = data.at(-1)
						return {
							object: "list" as const,
							data,
							has_more: response.hasMore,
							next_cursor:
								response.hasMore && lastVersion !== undefined
									? encodeVersionCursor(lastVersion.versionNumber)
									: null,
						}
					}),
				)
				.handle("retrieveVersion", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const version = yield* persistence.getVersion(
							tenant.orgId,
							params.id,
							params.version_id,
						)

						return yield* toV2VersionDetail(version)
					}),
				)
				.handle("restoreVersion", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						if (
							!canReadTelemetry(tenant.scopes) ||
							!Policy.can(tenant.permissions, "query:sql")
						) {
							const { document: current } = yield* persistence.get(tenant.orgId, params.id)
							const version = yield* persistence.getVersion(
								tenant.orgId,
								params.id,
								params.version_id,
							)
							yield* requireRawSqlAccess(tenant, current.widgets, version.snapshot.widgets)
						}
						const stored = yield* persistence.restoreVersion(
							tenant.orgId,
							tenant.userId,
							params.id,
							params.version_id,
						)
						const dashboard = stored.document
						yield* recordHttpAudit("dashboard.version_restored", {
							resourceId: dashboard.id,
							metadata: {
								name: dashboard.name,
								version_id: encodePublicId(
									PublicIdPrefixes.dashboardVersion,
									params.version_id,
								),
							},
						})

						return yield* toV2DashboardMutation(stored)
					}),
				)
				.handle("listTemplates", ({ query }) =>
					Effect.map(
						paginateArray(
							Arr.map(listTemplateMetadata(), (template) =>
								toV2Template(new DashboardTemplateMetadata(template)),
							),
							query,
						),
						(page) => ({ object: "list" as const, ...page }),
					),
				)
				// Read-only sibling of `instantiateTemplate`: same pure build, nothing
				// persisted. Unlike instantiate it does not enforce required
				// parameters — the picker previews a template before you have filled
				// them in, and showing the dashboard you would get is the whole point.
				.handle("previewTemplate", ({ params, payload }) =>
					Effect.gen(function* () {
						const template = getTemplate(params.template_id)
						if (!template)
							return yield* new DashboardTemplateNotFoundError({
								templateId: params.template_id,
								message: "No such dashboard template.",
							})

						const unspellable = unspellableTemplateParameters(template, payload.parameters ?? {})
						if (unspellable.length > 0) {
							return yield* V2ParameterInvalid.make(
								unspellableTemplateParametersMessage(unspellable),
								{ param: "parameters" },
							)
						}

						const built = yield* Effect.try({
							try: () => template.build(payload.parameters ?? {}),
							catch: (error) =>
								V2ParameterInvalid.make(
									error instanceof Error ? error.message : "Template build failed",
									{ param: "parameters" },
								),
						})

						return {
							object: "dashboard_template_preview" as const,
							name: built.name,
							timeRange: built.timeRange,
							widgets: yield* toV2Widgets(built.widgets),
							variables: built.variables ?? [],
						}
					}),
				)
				.handle("instantiateTemplate", ({ params, payload }) =>
					Effect.gen(function* () {
						const template = getTemplate(params.template_id)
						if (!template)
							return yield* new DashboardTemplateNotFoundError({
								templateId: params.template_id,
								message: "No such dashboard template.",
							})

						const provided: TemplateParameterValues = payload.parameters ?? {}
						const missing = Arr.map(
							Arr.filter(
								template.parameters,
								(parameter) => parameter.required && !provided[parameter.key],
							),
							(parameter) => parameter.key,
						)
						if (missing.length > 0) {
							return yield* V2ParameterMissing.make(
								`Missing required template parameters: ${Arr.join(missing, ", ")}`,
								{ param: "parameters" },
							)
						}

						// Refused, not built: the widgets would lose the filter and read every service.
						const unspellable = unspellableTemplateParameters(template, provided)
						if (unspellable.length > 0) {
							return yield* V2ParameterInvalid.make(
								unspellableTemplateParametersMessage(unspellable),
								{ param: "parameters" },
							)
						}

						const built = yield* Effect.try({
							try: () => template.build(provided),
							catch: (error) =>
								V2ParameterInvalid.make(
									error instanceof Error ? error.message : "Template build failed",
									{ param: "parameters" },
								),
						})

						// The whole build, so a template's sections and variables come along.
						const portable = new PortableDashboardDocument({
							...built,
							name: payload.name ?? built.name,
						})
						const tenant = yield* CurrentTenant.Context
						const stored = yield* persistence.create(tenant.orgId, tenant.userId, portable)
						const dashboard = stored.document
						yield* recordHttpAudit("dashboard.created", {
							resourceId: dashboard.id,
							metadata: {
								name: dashboard.name,
								source: "template",
								template_id: params.template_id,
							},
						})

						return yield* toV2DashboardMutation(stored)
					}),
				)
				// Share management. Every operation is `<verb>Share(id, widgetId)` —
				// see the helpers above the handler chain.
				.handle("listShares", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* persistence.get(tenant.orgId, params.id)
						const live = yield* shares.listForDashboard(tenant.orgId, params.id)

						return Arr.map(live, toV2DashboardShare(tenant.scopes))
					}),
				)
				.handle("retrieveShare", ({ params }) => retrieveShare(params.id, null))
				.handle("upsertShare", ({ params, payload }) =>
					openScope(params.id, null).pipe(
						Effect.flatMap((context) => upsertShareIn(context, payload)),
					),
				)
				.handle("rotateShare", ({ params }) => rotateShare(params.id, null))
				.handle("revokeShare", ({ params }) => revokeShare(params.id, null))
				.handle("retrieveWidgetShare", ({ params }) => retrieveShare(params.id, params.widget_id))
				.handle("upsertWidgetShare", ({ params, payload }) =>
					Effect.gen(function* () {
						const context = yield* openScope(params.id, params.widget_id)

						// Minting a link for a widget that does not exist would produce a
						// token that resolves to a permanently blank tile, so the widget is
						// checked here rather than at first view.
						if (!Arr.some(context.dashboard.widgets, (w) => w.id === params.widget_id)) {
							return yield* new ShareWidgetNotFoundError({
								message: "That widget is not on this dashboard.",
								widgetId: params.widget_id,
							})
						}

						return yield* upsertShareIn(context, payload)
					}),
				)
				.handle("rotateWidgetShare", ({ params }) => rotateShare(params.id, params.widget_id))
				.handle("revokeWidgetShare", ({ params }) => revokeShare(params.id, params.widget_id))
		)
	}),
)
