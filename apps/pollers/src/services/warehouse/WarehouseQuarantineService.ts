/**
 * Counts the rows the managed warehouse refused to store. Tinybird answers an insert with success and
 * moves a row that fails its column types to `<datasource>_quarantine`, so neither the gateway nor a
 * Worker sees the loss. The alert rule over this tick's log is in `self-monitoring.ts`.
 */
import { parseStatement } from "@maple-dev/effect-orm/sql"
import { createTinybirdSqlClient } from "@maple/backend-core/warehouse/tinybird-client"
import { managedReadsAreTinybird, WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { Array as Arr, Context, Effect, Layer, Number as Num, Redacted, Schema } from "effect"

// Counts every tick over a trailing hour, four ticks long: one failed tick hides nothing.
const QUARANTINE_SQL = Arr.join(
	[
		"SELECT datasource_name AS datasource, toUInt32(sum(rows_quarantine)) AS quarantined",
		"FROM tinybird.datasources_ops_log",
		"WHERE timestamp >= now() - INTERVAL 1 HOUR AND rows_quarantine > 0",
		"GROUP BY datasource",
		"ORDER BY quarantined DESC",
		"FORMAT JSON",
	],
	"\n",
)

const QuarantineRows = Schema.Array(Schema.Struct({ datasource: Schema.String, quarantined: Schema.Number }))
const decodeRows = Schema.decodeUnknownEffect(QuarantineRows)

/** Datasources named in the log. The total covers all of them. */
const MAX_NAMED_DATASOURCES = 20

export interface WarehouseQuarantineSummary {
	/** Rows quarantined in the last hour, over every datasource. */
	readonly quarantinedRows: number
	/** The datasources they were meant for, most rows first, as `name=rows`. */
	readonly datasources: ReadonlyArray<string>
}

const NOTHING: WarehouseQuarantineSummary = { quarantinedRows: 0, datasources: [] }

export class WarehouseQuarantineService extends Context.Service<WarehouseQuarantineService>()(
	"@maple/pollers/services/WarehouseQuarantineService",
	{
		make: Effect.gen(function* () {
			const config = yield* WarehouseConfig
			const client = yield* createTinybirdSqlClient({
				kind: "tinybird",
				host: config.TINYBIRD_HOST,
				token: Redacted.value(config.TINYBIRD_TOKEN),
			})

			const runTick = Effect.fn("WarehouseQuarantineService.runTick")(function* () {
				// Only Tinybird quarantines; plain ClickHouse stores or refuses the whole insert.
				if (!managedReadsAreTinybird(config)) return NOTHING
				const { data } = yield* client.sql(parseStatement(QUARANTINE_SQL))
				const rows = yield* decodeRows(data)
				return {
					quarantinedRows: Num.sumAll(Arr.map(rows, (row) => row.quarantined)),
					datasources: Arr.map(
						Arr.take(rows, MAX_NAMED_DATASOURCES),
						(row) => `${row.datasource}=${row.quarantined}`,
					),
				} satisfies WarehouseQuarantineSummary
			})

			return { runTick }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
