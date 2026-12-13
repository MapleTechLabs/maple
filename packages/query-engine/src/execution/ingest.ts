import { WarehouseScopeError } from "@maple/domain/http/warehouse-errors"
import { Number as Num, Clock, Effect, Array as Arr } from "effect"
import type { GetClient } from "./client-cache"
import { mapWarehouseError, warehouseFailureAttributes } from "./errors"
import type { ExecutionTenant, IngestOptions, WarehouseRouteResolver } from "./ports"
import { transientRetry } from "./retry-policy"
import { routeAttributes, tenantAttributes } from "./telemetry"

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null

/**
 * Whether an ingest row is tagged for `orgId` and no other org: by its `OrgId`
 * column, or by `resource_attributes.maple_org_id` on raw telemetry rows.
 */
const rowBelongsTo = (row: unknown, orgId: string): boolean => {
	if (!isRecord(row)) return false
	// `org_id` is the ingestion-JSON key of the datasources that map OrgId by jsonPath
	// (session_replays, product_events); every tag a row carries must match.
	const tags = Arr.filter(
		[
			row.OrgId,
			row.org_id,
			isRecord(row.resource_attributes) ? row.resource_attributes.maple_org_id : undefined,
		],
		(tag) => tag !== undefined,
	)
	return tags.length > 0 && Arr.every(tags, (tag) => tag === orgId)
}

export const makeIngest = (resolveRoute: WarehouseRouteResolver, getClient: GetClient) =>
	Effect.fn("WarehouseQueryService.ingest")(function* <T>(
		tenant: ExecutionTenant,
		datasource: string,
		rows: ReadonlyArray<T>,
		options?: IngestOptions,
	) {
		yield* Effect.annotateCurrentSpan({
			datasource,
			orgId: tenant.orgId,
			rowCount: rows.length,
			"db.operation.name": "INSERT",
			"db.collection.name": datasource,
			"db.query.summary": `INSERT ${datasource}`,
			"db.operation.batch.size": rows.length,
		})

		if (rows.length === 0) return

		const label = `ingest:${datasource}`
		// Writes skip the DSL's OrgId filter, and some callers forward rows a
		// per-org warehouse returned, so every row must belong to the writer.
		if (!Arr.every(rows, (row) => rowBelongsTo(row, tenant.orgId))) {
			return yield* new WarehouseScopeError({
				pipeName: label,
				message: `Refused to ingest rows whose OrgId is not the writing org (${datasource})`,
			})
		}

		const resolved = yield* resolveRoute(tenant, "ingest", label)
		const clientSource = resolved.source === "org-byo" ? "org_override" : "managed"
		yield* Effect.annotateCurrentSpan({
			"warehouse.backend": resolved.config.kind,
			"warehouse.route": "ingest",
			"warehouse.config_source": resolved.source,
		})

		const client = yield* getClient(resolved).pipe(
			Effect.mapError((error) => mapWarehouseError(label, error)),
		)
		const insertStartedAtMs = yield* Clock.currentTimeMillis

		const bestEffort = options?.bestEffort === true

		yield* client.insert(datasource, rows, { durable: options?.durable === true }).pipe(
			Effect.mapError((error) => mapWarehouseError(label, error)),
			// A 5xx/520 is usually a blip, but it can follow a landed write, so only
			// callers that tolerate a duplicate row opt in.
			(insert) => (options?.retryTransient === true ? Effect.retry(insert, transientRetry) : insert),
			Effect.tap(() =>
				Effect.gen(function* () {
					const completedAtMs = yield* Clock.currentTimeMillis
					yield* Effect.annotateCurrentSpan({
						"db.duration_ms": Num.subtract(completedAtMs, insertStartedAtMs),
						"result.rowCount": rows.length,
					})
				}),
			),
			Effect.tapError((error) =>
				Effect.gen(function* () {
					const completedAtMs = yield* Clock.currentTimeMillis
					yield* Effect.annotateCurrentSpan({
						"db.duration_ms": Num.subtract(completedAtMs, insertStartedAtMs),
						...warehouseFailureAttributes(error),
					})
					const log = bestEffort ? Effect.logWarning : Effect.logError
					yield* log("WarehouseQueryService.ingest failed", {
						datasource,
						rowCount: rows.length,
						backend: resolved.config.kind,
						errorTag: error._tag,
						message: error.message,
					})
				}),
			),
			// A best-effort write the caller would drop anyway is swallowed here,
			// inside the span, so its loss is a Warn and never an Error span.
			(insert) => (bestEffort ? Effect.ignore(insert) : insert),
			Effect.withSpan("WarehouseQueryService.insert", {
				kind: "client",
				attributes: {
					...tenantAttributes(tenant),
					clientSource,
					...routeAttributes(resolved, "ingest"),
					"warehouse.best_effort": bestEffort,
					datasource,
				},
			}),
		)
	})
