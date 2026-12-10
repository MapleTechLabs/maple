import { Schema } from "effect"

// Back from Stripe (`?checkout=complete`), a page waits on the Autumn sync. It re-reads the customer
// every poll until the plan shows up, or gives up at the timeout.

export const Model = Schema.Literals(["Idle", "Confirming", "TimedOut"])

export type Model = typeof Model.Type
