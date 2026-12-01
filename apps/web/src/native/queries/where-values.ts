// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The values of the attribute key a where editor's caret is in, for its suggestions. */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { lookupWhereValues, WhereValuesRequest } from "../../page/kit/where-field-command"
import { warehouseRead } from "./warehouse"

/** One key's values: span or resource attributes over a window, or a metric's. */
export class ReadWhereKeyValues extends Query.Service<ReadWhereKeyValues>()("maple/ReadWhereKeyValues", {
	args: { request: WhereValuesRequest },
	success: Schema.Array(Schema.String),
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ request }: { readonly request: WhereValuesRequest }) =>
			warehouseRead(lookupWhereValues(request)),
		),
	)
}
