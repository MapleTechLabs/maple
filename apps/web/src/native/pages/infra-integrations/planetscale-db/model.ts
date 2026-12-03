import { Schema } from "effect"

/** The branch table's measure. */
export const Measure = Schema.Literals(["connections", "cpu", "memory", "storage", "lag"])
export type Measure = typeof Measure.Type

export const BreakdownSortKey = Schema.Literals(["branch", "value"])
export type BreakdownSortKey = typeof BreakdownSortKey.Type

/** The sidebar's facets and the free-text branch filter. */
export const FilterKey = Schema.Literals(["branches", "branchStates", "branchRoles", "branchContains"])
export type FilterKey = typeof FilterKey.Type
