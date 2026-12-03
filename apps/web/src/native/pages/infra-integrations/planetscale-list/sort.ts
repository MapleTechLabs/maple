import { Schema } from "effect"

/** The fleet table's sortable columns. */
export const SortKey = Schema.Literals([
	"name",
	"branchCount",
	"connectionsAvg",
	"cpuMaxPercent",
	"memMaxPercent",
	"storageUsedPercent",
	"replicaLagMaxSeconds",
])
export type SortKey = typeof SortKey.Type
