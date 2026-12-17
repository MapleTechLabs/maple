import { GcpLogRuntime } from "@maple/primitives"
import { Schema } from "effect"

export const GcpFlags = Schema.Struct({
	logs_enabled: Schema.Boolean,
	metrics_enabled: Schema.Boolean,
	security_enabled: Schema.Boolean,
})

export type GcpFlags = typeof GcpFlags.Type

/** `GcpLogFilterDraft`: null is a choice not made. */
export const LogFilterDraft = Schema.Struct({
	keep: Schema.NullOr(Schema.Boolean),
	runtimes: Schema.NullOr(Schema.Array(GcpLogRuntime)),
})

export type LogFilterDraft = typeof LogFilterDraft.Type

/** When the run step was entered, and the report on record then. */
export const ApplyOpened = Schema.Struct({
	at: Schema.Number,
	rerun: Schema.Boolean,
	seen: Schema.NullOr(Schema.String),
})

export type ApplyOpened = typeof ApplyOpened.Type

/** How Google Cloud is set up, asked before every Set up step. */
export const SetupMethod = Schema.Literals(["script", "manual", "terraform", "alchemy"])

export type SetupMethod = typeof SetupMethod.Type

export const Capability = Schema.Literals(["logs", "metrics", "security"])

export type Capability = typeof Capability.Type
