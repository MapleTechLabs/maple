// A type-only bridge that reads an id column as an `Option`. It does not change the SQL.

import { Option, Schema, SchemaGetter } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { SpanId, TraceId } from "@maple/primitives"

/** `''` on the wire is no id; anything else must pass the id's own checks. */
export const EmptyAsNone = <S extends Schema.Codec<string, string>>(id: S) =>
	Schema.String.pipe(
		Schema.decodeTo(Schema.Option(id), {
			decode: SchemaGetter.transform((wire: string) =>
				wire === "" ? Option.none<string>() : Option.some(wire),
			),
			encode: SchemaGetter.transform((value: Option.Option<string>) =>
				Option.getOrElse(value, () => ""),
			),
		}),
	)

const OptionalTraceId = EmptyAsNone(TraceId)
const OptionalSpanId = EmptyAsNone(SpanId)

/**
 * An error occurrence's trace id, `None` when the row has none: an occurrence
 * recorded off a log without trace context stores `''`, which the brand rejects.
 */
export const optionalTraceId = <E extends CH.Expr<TraceId>>(expr: E) =>
	CH.makeExpr(expr.toFragment(), OptionalTraceId, undefined, [expr])

/** An error occurrence's span id, `None` when it was not recorded on a span. */
export const optionalSpanId = <E extends CH.Expr<SpanId>>(expr: E) =>
	CH.makeExpr(expr.toFragment(), OptionalSpanId, undefined, [expr])
