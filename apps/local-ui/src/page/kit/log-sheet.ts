import type { SpanId, TraceId } from "@maple/domain"
import { hrefFor } from "../../route"

/** The trace page with the log's span selected. */
export const traceHash = (traceId: TraceId, spanId: SpanId | undefined): string =>
	hrefFor(
		`/traces/${encodeURIComponent(traceId)}`,
		new URLSearchParams(spanId === undefined ? {} : { spanId }),
	)
