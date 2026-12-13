import type { RawSqlValidationError } from "@maple/domain/http/warehouse-errors"
import { Number as Num, Clock, Effect, Schema } from "effect"
import { BackendDialect, warehouseTargetAttributes } from "./backend"
import { WarehouseResponseLimitError } from "./response-limits"
import { warehouseFailureAttributes, type WarehouseClassifiedError } from "./errors"
import {
	SQL_LOG_MAX,
	SQL_TRACE_MAX,
	fingerprintSql,
	redactSqlLiterals,
	summarizeSql,
	truncateSql,
} from "./fingerprint"
import type { ExecutionTenant, RoutePurpose, SqlQueryOptions, WarehouseRoute } from "./ports"
import type { prepareStatement } from "./prepare-statement"

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
/** Staged telemetry threshold before enforcing a hard default response byte cap. */
const LARGE_RESPONSE_BYTES_WARNING = Num.multiply(Num.multiply(16, 1024), 1024)

export const tenantAttributes = (tenant: ExecutionTenant) => ({
	orgId: tenant.orgId,
	"tenant.userId": tenant.userId,
	"tenant.authMode": tenant.authMode,
})

export const routeAttributes = (resolved: WarehouseRoute, purpose: RoutePurpose) => {
	const dialect = BackendDialect[resolved.config.kind]
	return {
		"db.client": dialect.dbClient,
		"db.system.name": dialect.dbSystemName,
		"peer.service": dialect.peerService,
		...warehouseTargetAttributes(resolved.config),
		"warehouse.backend": resolved.config.kind,
		"warehouse.route": purpose,
		"warehouse.config_source": resolved.source,
	}
}

export const traceStatement = Effect.fnUntraced(function* (
	tenant: ExecutionTenant,
	pipe: string,
	options: SqlQueryOptions | undefined,
	resolved: WarehouseRoute,
	{ statement, settings, driverOptions }: ReturnType<typeof prepareStatement>,
) {
	const finalSql = statement.text
	const sqlLength = finalSql.length
	const redactedSql = redactSqlLiterals(finalSql)
	// Hash the body so different profiles and wire formats share a single query shape.
	const sqlFingerprint = fingerprintSql(statement.body)
	const { operation, collection, summary } = summarizeSql(statement.body)
	yield* Effect.annotateCurrentSpan({
		"maple.warehouse.read_only": driverOptions.readOnly !== undefined,
		"db.query.text": truncateSql(redactedSql, SQL_TRACE_MAX),
		"db.query.length": sqlLength,
		"db.query.truncated": sqlLength > SQL_TRACE_MAX,
		"db.query.fingerprint": sqlFingerprint,
		...(operation && { "db.operation.name": operation }),
		...(collection && { "db.collection.name": collection }),
		...(summary && { "db.query.summary": summary }),
	})
	if (settings)
		yield* encodeJson(settings).pipe(
			Effect.flatMap((json) => Effect.annotateCurrentSpan("ch.settings", json)),
			Effect.ignore,
		)

	const fields = {
		pipe,
		context: options?.context,
		orgId: tenant.orgId,
		backend: resolved.config.kind,
		sqlFingerprint,
		profile: options?.profile,
	}
	const failure = Effect.fnUntraced(function* (
		error: WarehouseClassifiedError | WarehouseResponseLimitError | RawSqlValidationError,
		durationMs: number,
		retryAttempts: number,
	) {
		yield* Effect.annotateCurrentSpan(warehouseFailureAttributes(error))
		const log = Schema.is(WarehouseResponseLimitError)(error) ? Effect.logWarning : Effect.logError
		yield* log("WarehouseQueryService.executeSql failed", {
			...fields,
			durationMs,
			retryAttempts,
			errorTag: error._tag,
			message: redactSqlLiterals(error.message),
			sql: truncateSql(redactedSql, SQL_LOG_MAX),
			sqlLength,
		})
	})
	const success = Effect.fnUntraced(function* (rowCount: number, responseBytes: number | undefined) {
		yield* Effect.annotateCurrentSpan({
			"result.rowCount": rowCount,
			"db.response.returned_rows": rowCount,
		})
		if (responseBytes === undefined) return
		yield* Effect.annotateCurrentSpan("db.response.bytes", responseBytes)
		if (responseBytes > LARGE_RESPONSE_BYTES_WARNING) {
			yield* Effect.logWarning("Warehouse query returned large response body", {
				...fields,
				responseBytes,
				rowCount,
			})
		}
	})
	return { failure, success }
})

/** Total duration includes routing and client setup. DB duration starts at the first attempt. */
export const recordTiming = Effect.fnUntraced(function* (
	startedAtMs: number,
	sqlStartedMs: number,
	retries: number,
) {
	const now = yield* Clock.currentTimeMillis
	const elapsed = Num.subtract(now, sqlStartedMs)
	yield* Effect.annotateCurrentSpan({
		"db.duration_ms": elapsed,
		"db.total_duration_ms": Num.subtract(now, startedAtMs),
		"db.retry.attempts": retries,
	})
	return elapsed
})
