import { Schema } from "effect"
import { SpanDetailRequest, SpanLogsRequest, SpanProfileRequest } from "../trace-source"

const Attributes = Schema.Record(Schema.String, Schema.String)

/** A detail read: the trace's trimmed maps stand in when the source has no row for the span. */
export const DetailFetch = Schema.Struct({
	key: Schema.String,
	request: SpanDetailRequest,
	fallback: Schema.Struct({ spanAttributes: Attributes, resourceAttributes: Attributes }),
})
export type DetailFetch = typeof DetailFetch.Type

export const LogsFetch = Schema.Struct({ key: Schema.String, request: SpanLogsRequest })
export type LogsFetch = typeof LogsFetch.Type

export const ProfileFetch = Schema.Struct({ key: Schema.String, request: SpanProfileRequest })
export type ProfileFetch = typeof ProfileFetch.Type

export const AttributeScope = Schema.Literals(["span", "resource"])
export type AttributeScope = typeof AttributeScope.Type
