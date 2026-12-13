import { Number as Num, Effect, Array as Arr, Option, String as Str } from "effect"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

/** The label error_events gives a span with status Error and no message or exception. */
export const UNKNOWN_ERROR_LABEL = "Unknown Error"

export const isUnlabelledError = (label: string): boolean => label === "" || label === UNKNOWN_ERROR_LABEL

export interface OccurrenceSpanFacts {
	readonly spanName: string
	readonly httpMethod: string
	readonly httpRoute: string
	readonly httpStatus: string
}

/**
 * "GET 404 /api/org" from what the failing span was doing, or "" when it says nothing.
 * Used in place of "Unknown Error", which hid that 22k events were bot 404s.
 */
export const spanErrorLabel = (span: OccurrenceSpanFacts): string => {
	const method = Str.trim(span.httpMethod)
	const status = Str.trim(span.httpStatus)
	const name = Str.trim(span.spanName)
	// Server span names usually lead with the method already ("GET /api/org").
	const target =
		Str.trim(span.httpRoute) ||
		(method !== "" && Str.startsWith(`${Str.toUpperCase(method)} `)(Str.toUpperCase(name))
			? Str.slice(Num.increment(method.length))(name)
			: name)
	if (method === "" && status === "") return name === "" ? "" : `${name} (no exception)`
	return Arr.join(
		Arr.filter([method, status, target], (part) => part !== ""),
		" ",
	)
}

/**
 * Span-derived labels for the given exception-less fingerprints, keyed by fingerprint.
 * Two point reads: the newest occurrence of each fingerprint (error_events, sorted by
 * fingerprint), then those spans by trace id. Fingerprints whose span aged out are absent.
 */
export const labelExceptionlessFingerprints = Effect.fn("Observability.labelExceptionlessFingerprints")(
	function* (input: { readonly fingerprintHashes: ReadonlyArray<string>; readonly timeRange: TimeRange }) {
		const labels = new Map<string, string>()
		if (input.fingerprintHashes.length === 0) return labels
		const executor = yield* WarehouseExecutor
		const params = {
			orgId: executor.orgId,
			startTime: input.timeRange.startTime,
			endTime: input.timeRange.endTime,
		}
		const occurrences = yield* executor.compiledQuery(
			CH.compile(
				CH.errorFingerprintOccurrencesQuery({ fingerprintHashes: input.fingerprintHashes }),
				params,
			),
			{ profile: "list", context: "errorFingerprintOccurrences" },
		)
		// An occurrence with no span (recorded off a log) has nothing to take a label from.
		const withSpan = Arr.flatMap(occurrences, (o) =>
			Option.match(Option.all({ traceId: o.traceId, spanId: o.spanId }), {
				onNone: () => [],
				onSome: (ids) => [{ fingerprintHash: o.fingerprintHash, ...ids }],
			}),
		)
		if (withSpan.length === 0) return labels
		const spans = yield* executor.compiledQuery(
			CH.compile(
				CH.errorOccurrenceSpansQuery({
					traceIds: Arr.map(withSpan, (o) => o.traceId),
					spanIds: Arr.map(withSpan, (o) => o.spanId),
				}),
				params,
			),
			{ profile: "list", context: "errorOccurrenceSpans" },
		)
		const bySpan = new Map(Arr.map(spans, (span) => [span.spanId, span]))
		for (const occurrence of withSpan) {
			const span = bySpan.get(occurrence.spanId)
			const label = span === undefined ? "" : spanErrorLabel(span)
			if (label !== "") labels.set(occurrence.fingerprintHash, label)
		}
		return labels
	},
)
