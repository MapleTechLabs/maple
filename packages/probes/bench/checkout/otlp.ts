import type { AttributeValue, HrTime } from "@opentelemetry/api"
import type { ReadableSpan } from "@opentelemetry/sdk-trace"

const anyValue = (value: AttributeValue | undefined): object => {
	if (typeof value === "string") return { stringValue: value }
	if (typeof value === "boolean") return { boolValue: value }
	if (typeof value === "number")
		return Number.isInteger(value) ? { intValue: value } : { doubleValue: value }
	if (Array.isArray(value))
		return { arrayValue: { values: value.map((item) => anyValue(item ?? undefined)) } }
	return {}
}

const attributes = (values: Readonly<Record<string, AttributeValue | undefined>> = {}) =>
	Object.entries(values).map(([key, value]) => ({ key, value: anyValue(value) }))

const nanos = ([seconds, fraction]: HrTime) => `${BigInt(seconds) * 1_000_000_000n + BigInt(fraction)}`

/** An OTLP/JSON trace request for spans of one tracer, which is all this service has. */
export const traceRequest = (spans: ReadonlyArray<ReadableSpan>): string =>
	JSON.stringify({
		resourceSpans: [
			{
				resource: { attributes: attributes(spans[0]?.resource.attributes) },
				scopeSpans: [
					{
						scope: { name: spans[0]?.instrumentationScope.name },
						spans: spans.map((span) => ({
							traceId: span.spanContext().traceId,
							spanId: span.spanContext().spanId,
							parentSpanId: span.parentSpanContext?.spanId,
							name: span.name,
							// OTLP reserves 0 for an unset kind, which the API has no value for.
							kind: span.kind + 1,
							startTimeUnixNano: nanos(span.startTime),
							endTimeUnixNano: nanos(span.endTime),
							attributes: attributes(span.attributes),
							events: span.events.map((event) => ({
								name: event.name,
								timeUnixNano: nanos(event.time),
								attributes: attributes(event.attributes),
							})),
							status: span.status,
						})),
					},
				],
			},
		],
	})
