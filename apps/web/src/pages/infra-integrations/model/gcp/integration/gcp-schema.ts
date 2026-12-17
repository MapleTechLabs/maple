import { Schema } from "effect"

export const LogVolume = Schema.Struct({
	total: Schema.Number,
	errors: Schema.Number,
	warnings: Schema.Number,
	hourly: Schema.Array(Schema.Number),
})

export type LogVolume = typeof LogVolume.Type

/** A connection removed before its cleanup script was seen to run. */
export const RemovedConnector = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	hostProjectId: Schema.String,
	cleanupScript: Schema.String,
	reported: Schema.Boolean,
})

export type RemovedConnector = typeof RemovedConnector.Type
