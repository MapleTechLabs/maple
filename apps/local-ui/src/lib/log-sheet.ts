import { Option, String as Str } from "effect"
import { hrefFor } from "../route"

/** The trace page with the log's span selected when the log names one. */
export const traceHash = (traceId: string, spanId: string | undefined): string =>
	hrefFor(
		`/traces/${encodeURIComponent(traceId)}`,
		new URLSearchParams(
			Option.match(Option.filter(Option.fromNullishOr(spanId), Str.isNonEmpty), {
				onNone: () => [],
				onSome: (id) => [["spanId", id]],
			}),
		),
	)
