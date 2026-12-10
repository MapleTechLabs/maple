import { Schema } from "effect"

// The sessions list, as Schemas: the columns the list card reads.

export const SessionRow = Schema.Struct({
	sessionId: Schema.String,
	startTime: Schema.DateTimeUtc,
	durationMs: Schema.NullOr(Schema.Number),
	status: Schema.String,
	lastActivityAt: Schema.NullOr(Schema.DateTimeUtc),
	userId: Schema.String,
	userName: Schema.String,
	userEmail: Schema.String,
	urlInitial: Schema.String,
	browserName: Schema.String,
	osName: Schema.String,
	deviceType: Schema.String,
	pageViews: Schema.Number,
	clickCount: Schema.Number,
	errorCount: Schema.Number,
	traceCount: Schema.Number,
})
export type SessionRow = typeof SessionRow.Type

export const SessionPages = Schema.Struct({
	pages: Schema.Array(Schema.Array(SessionRow)),
	hasNextPage: Schema.Boolean,
})
export type SessionPages = typeof SessionPages.Type

export const FacetOption = Schema.Struct({ name: Schema.String, count: Schema.Number })
export type FacetOption = typeof FacetOption.Type

export const SessionFacets = Schema.Struct({
	service: Schema.Array(FacetOption),
	browser: Schema.Array(FacetOption),
	device: Schema.Array(FacetOption),
	errorCount: Schema.Number,
})
export type SessionFacets = typeof SessionFacets.Type
