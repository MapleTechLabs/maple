import { Schema } from "effect"

// Where a source stands in `/sources/new`'s flow: Connect, Choose data, Go live.
// Each source answers it from its own status; the page frames the steps and owns which one shows.

export const FlowStage = Schema.Literals(["connect", "choose", "live"])

export type FlowStage = typeof FlowStage.Type
