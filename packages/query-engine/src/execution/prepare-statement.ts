import { MAX_RAW_SQL_RESULT_BYTES, MAX_RAW_SQL_RESULT_ROWS } from "@maple/domain/raw-sql"
import { parseStatement, withFormat, withSettings } from "@maple-dev/effect-orm/sql"
import {
	clickHouseSettings,
	mergeSettingsClauses,
	settingsClause,
	resolveSettings,
	stripTinybirdRestrictedSettings,
} from "../profiles"
import { BackendDialect, type WarehouseBackendKind } from "./backend"
import type { SqlQueryOptions } from "./ports"
import type { WarehouseResponseLimits } from "./response-limits"
import { clientTimeoutMs } from "./retry-policy"
import { Option } from "effect"

/**
 * How a statement reached the driver. `trusted` is a compiled read that passed the tenant-scope
 * gate, `cross-org` a compiled read declared to span tenants, `raw` SQL a caller wrote.
 */
export type SqlExecution = "trusted" | "raw" | "cross-org"

export const prepareStatement = (
	sql: string,
	backend: WarehouseBackendKind,
	execution: SqlExecution,
	options?: SqlQueryOptions,
	responseLimits?: WarehouseResponseLimits,
) => {
	const dialect = BackendDialect[backend]
	const resolvedSettings = resolveSettings(options)
	const settings = dialect.stripTinybirdRestrictedSettings
		? stripTinybirdRestrictedSettings(resolvedSettings)
		: resolvedSettings
	// Parsed once here and passed to the driver as a statement, so no driver
	// re-derives from SQL text which terminal clauses it already carries.
	const parsed = parseStatement(sql)
	// Read-only mode refuses a `SETTINGS` clause, so there the limits travel with the request.
	const readOnly =
		execution === "raw" && dialect.readOnlyRawSql ? { settings: clickHouseSettings(settings) } : undefined
	const statement = withFormat(
		withSettings(
			parsed,
			readOnly === undefined
				? mergeSettingsClauses(parsed.settings, settingsClause(settings))
				: parsed.settings,
		),
		dialect.wireFormat === "in-statement" ? (parsed.format ?? dialect.statementFormat) : undefined,
	)
	// A caller-supplied budget wins: a trusted query that knows its own response
	// can blow the Worker heap (session replay's rrweb payloads) opts in
	// explicitly. Raw SQL keeps its standing caps.
	const effectiveResponseLimits =
		responseLimits ??
		(execution === "raw"
			? { maxRows: MAX_RAW_SQL_RESULT_ROWS, maxBytes: MAX_RAW_SQL_RESULT_BYTES }
			: undefined)

	return {
		statement,
		settings,
		attemptTimeoutMs: clientTimeoutMs(options?.profile, settings?.maxExecutionTime),
		driverOptions: {
			...Option.match(Option.fromUndefinedOr(effectiveResponseLimits), {
				onNone: () => undefined,
				onSome: (effectiveResponseLimits) => ({ responseLimits: effectiveResponseLimits }),
			}),
			...Option.match(Option.fromUndefinedOr(readOnly), {
				onNone: () => undefined,
				onSome: (readOnly) => ({ readOnly }),
			}),
		},
	}
}
