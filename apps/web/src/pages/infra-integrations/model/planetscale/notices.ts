import * as Num from "effect/Number"
import { toEpochMs } from "@maple/ui/lib/time-format"

export const BRANCH_ABSENCE_COPY = {
	excluded: "Excluded from metrics collection by this connection's branch filters.",
	"no-data": "No metrics for this branch in this window",
} as const

const INVENTORY_STALE_MS = Num.multiply(Num.multiply(90, 60), 1000)

export const inventoryIsStale = (lastInventoryAt: string | null, nowMs: number): boolean =>
	lastInventoryAt !== null && Num.subtract(nowMs, toEpochMs(lastInventoryAt)) > INVENTORY_STALE_MS
