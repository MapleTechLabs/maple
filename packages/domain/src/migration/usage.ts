// What imported history adds to the bill: Maple's normal rates on the imported amount. There is no
// price for importing. Before the plan's included amounts, so it is the most it can cost.

import { Number as Num, Schema } from "effect"
import type { RetentionDaysBySignal } from "../retention"
import { DATA_RATES, DAYS_PER_MONTH, INGEST_RATES_PER_GB } from "../storage-pricing"
import type { MigrationHistorySignal } from "./model"

/** Per million product events. */
export const EVENT_RATE_PER_MILLION = 5
const BYTES_PER_GB = 1_000_000_000

export const MigrationUsage = Schema.Struct({
	/** For receiving it, once. */
	ingestUsd: Schema.Number,
	/** For keeping it, over its whole retention period. */
	storageUsd: Schema.Number,
})
export type MigrationUsage = typeof MigrationUsage.Type

export const migrationUsageOf = (
	signal: MigrationHistorySignal,
	amount: { readonly records: number; readonly bytes: number },
	retention: RetentionDaysBySignal,
): MigrationUsage => {
	if (signal === "events") {
		return {
			ingestUsd: Num.multiply(Num.divideUnsafe(amount.records, 1_000_000), EVENT_RATE_PER_MILLION),
			storageUsd: 0,
		}
	}
	const gb = Num.divideUnsafe(amount.bytes, BYTES_PER_GB)
	const months = Num.divideUnsafe(retention[signal], DAYS_PER_MONTH)
	return {
		ingestUsd: Num.multiply(gb, INGEST_RATES_PER_GB[signal]),
		storageUsd: Num.multiply(Num.multiply(gb, months), DATA_RATES.storagePerGbMonth),
	}
}
