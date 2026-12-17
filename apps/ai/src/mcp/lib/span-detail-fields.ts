/**
 * What `inspect_span` shows beyond the attribute maps: the span's events and links, bounded so
 * a span with hundreds of events or a long stack trace stays readable, and the infrastructure
 * its resource names, as `inspect_infra` arguments.
 */
import type { InspectSpanOutput } from "@maple/domain/mcp-outputs"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import {
	spanFlagBits,
	spanFlagsHex,
	type LinkedFromResult,
	type SpanDetailResult,
} from "@maple/query-engine/observability"
import { Array as Arr, Number as Num, Option, Order, Record as Rec, String as Str } from "effect"
import { formatDurationFromMs, untrustedText } from "./format"
import { doc, type DocBlock, type NextCall } from "./tool-doc"

type Output = typeof InspectSpanOutput.Type
type EventOutput = NonNullable<Output["events"]>[number]
type LinkOutput = NonNullable<Output["links"]>[number]
type InfraTarget = NonNullable<Output["infra"]>[number]
type Attributes = Readonly<Record<string, string>>

export const MAX_SPAN_EVENTS = 20
export const MAX_EVENT_ATTRIBUTES = 10
/** Enough for the top frames of a stack trace; the whole one can run to tens of kilobytes. */
export const MAX_EVENT_ATTRIBUTE_CHARS = 500
export const MAX_SPAN_LINKS = 20
export const MAX_LINK_ATTRIBUTES = 8
export const MAX_LINK_ATTRIBUTE_CHARS = 200
/** Event names, attribute keys, scope fields and link ids: short by nature, bounded anyway. */
export const MAX_NAME_CHARS = 200
/** The longest name Kubernetes gives an object; a longer value is not an entity name. */
const MAX_ENTITY_NAME_CHARS = 253

const EXCEPTION_EVENT = "exception"
/** How far either side of the span the suggested infrastructure read looks. */
const INFRA_WINDOW_PAD_MS = Num.multiply(15, 60_000)

/** A sampling weight as "1 in N", to two decimals: a threshold rarely lands on a whole number. */
export const oneIn = (sampleRate: number): string => `1 in ${Number(sampleRate.toFixed(2))}`

/** The text cut to `max` characters, saying how many it lost. */
export const clipText = (value: string, max: number): string =>
	value.length <= max ? value : `${Str.slice(0, max)(value)}… (+${Num.subtract(value.length, max)} chars)`

const isExceptionKey = Str.startsWith("exception.")

// `exception.*` first, then key order: the cut must not drop an exception's type or message.
const byAttributeKey = Order.combine(
	Order.mapInput(Order.Boolean, ([key]: readonly [string, string]) => !isExceptionKey(key)),
	Order.mapInput(Str.Order, ([key]: readonly [string, string]) => key),
)

/** At most `maxKeys` attributes, keys and values clipped, with the count left out. */
const boundAttributes = (attributes: Attributes, maxKeys: number, maxChars: number) => {
	const entries = Arr.sort(Rec.toEntries(attributes), byAttributeKey)
	const omitted = Num.subtract(entries.length, Num.ReducerMin.combine(entries.length, maxKeys))
	return {
		attributes: Rec.fromEntries(
			Arr.map(
				Arr.take(entries, maxKeys),
				([key, value]) => [clipText(key, MAX_NAME_CHARS), clipText(value, maxChars)] as const,
			),
		),
		...(omitted > 0 ? { omittedAttributes: omitted } : undefined),
	}
}

const byOffset = Order.mapInput(Order.Number, (event: { readonly offsetMs: number }) => event.offsetMs)

/**
 * The span's events in time order, capped. Past the cap exception events are kept first: they
 * are what a reader came for, and a retry loop can bury one under hundreds of others.
 */
export const boundSpanEvents = (
	events: NonNullable<SpanDetailResult["events"]>,
): { readonly events: ReadonlyArray<EventOutput>; readonly eventCount: number } => {
	const kept =
		events.length <= MAX_SPAN_EVENTS
			? events
			: Arr.sort(
					Arr.take(
						[
							...Arr.filter(events, (event) => event.name === EXCEPTION_EVENT),
							...Arr.filter(events, (event) => event.name !== EXCEPTION_EVENT),
						],
						MAX_SPAN_EVENTS,
					),
					byOffset,
				)
	return {
		eventCount: events.length,
		events: Arr.map(kept, (event) => ({
			name: clipText(event.name, MAX_NAME_CHARS),
			timestamp: event.timestamp,
			offsetMs: event.offsetMs,
			...boundAttributes(event.attributes, MAX_EVENT_ATTRIBUTES, MAX_EVENT_ATTRIBUTE_CHARS),
		})),
	}
}

/** The span's links in stored order, capped. */
export const boundSpanLinks = (
	links: NonNullable<SpanDetailResult["links"]>,
): { readonly links: ReadonlyArray<LinkOutput>; readonly linkCount: number } => ({
	linkCount: links.length,
	links: Arr.map(Arr.take(links, MAX_SPAN_LINKS), (link) => ({
		traceId: clipText(link.traceId, MAX_NAME_CHARS),
		spanId: clipText(link.spanId, MAX_NAME_CHARS),
		...boundAttributes(link.attributes, MAX_LINK_ATTRIBUTES, MAX_LINK_ATTRIBUTE_CHARS),
	})),
})

/**
 * The span's flags and what its SDK dropped at its limits. A field the row does not carry is
 * left out: an unknown count must never read as 0.
 */
export const spanFidelity = (
	result: Pick<
		SpanDetailResult,
		"flags" | "droppedAttributesCount" | "droppedEventsCount" | "droppedLinksCount"
	>,
) => {
	const bits = spanFlagBits(result.flags)
	return {
		...Option.match(Option.fromNullishOr(result.flags), {
			onNone: () => undefined,
			onSome: (flags) => ({ flags }),
		}),
		...Option.match(bits.sampled, {
			onNone: () => undefined,
			onSome: (sampledFlag) => ({ sampledFlag }),
		}),
		...Option.match(bits.parentIsRemote, {
			onNone: () => undefined,
			onSome: (parentIsRemote) => ({ parentIsRemote }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedAttributesCount), {
			onNone: () => undefined,
			onSome: (droppedAttributesCount) => ({ droppedAttributesCount }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedEventsCount), {
			onNone: () => undefined,
			onSome: (droppedEventsCount) => ({ droppedEventsCount }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedLinksCount), {
			onNone: () => undefined,
			onSome: (droppedLinksCount) => ({ droppedLinksCount }),
		}),
	}
}

/** "0x301: W3C sampled flag set, parent span ran in another process". Nothing for flags that say nothing. */
export const flagsText = (output: Output): string | undefined => {
	if (output.flags === undefined || output.sampledFlag === undefined) return undefined
	const parts = [
		output.sampledFlag
			? "W3C sampled flag set"
			: "W3C sampled flag clear (services that follow the flag may have left their part of the trace out)",
		...(output.parentIsRemote === true ? ["parent span ran in another process"] : []),
	]
	return `${spanFlagsHex(output.flags)}: ${Arr.join(parts, ", ")}`
}

const dropped = (count: number | undefined, singular: string): ReadonlyArray<string> =>
	count === undefined || count <= 0 ? [] : [`${count} ${count === 1 ? singular : `${singular}s`}`]

/** "12 attributes, 3 events, 1 link" for a span its SDK truncated; nothing when none or unknown. */
export const droppedText = (output: Output): string | undefined => {
	const parts = [
		...dropped(output.droppedAttributesCount, "attribute"),
		...dropped(output.droppedEventsCount, "event"),
		...dropped(output.droppedLinksCount, "link"),
	]
	return parts.length === 0
		? undefined
		: `${Arr.join(parts, ", ")} (the SDK cut them at its limits, so what is listed here is incomplete)`
}

const named = (resource: Attributes, key: string): Option.Option<string> =>
	Option.filter(Rec.get(resource, key), (name) => name !== "" && name.length <= MAX_ENTITY_NAME_CHARS)

/**
 * The entities `inspect_infra` can open for this span, most specific first. A Kubernetes pod
 * hides its container (that kind is a Docker container on a host) and a `host.name` equal to
 * the pod's name (the pod's own hostname, which no host entity carries). A container is named
 * without its host: a span's `host.name` is often the container's own hostname, and
 * `inspect_infra` would then match nothing.
 */
export const spanInfraTargets = (resource: Attributes): ReadonlyArray<InfraTarget> => {
	const pod = named(resource, "k8s.pod.name")
	const host = named(resource, "host.name")
	const container = Option.isSome(pod) ? Option.none<string>() : named(resource, "container.name")
	const targets: ReadonlyArray<Option.Option<InfraTarget>> = [
		Option.map(pod, (name) => ({
			kind: "pod",
			name,
			...Option.match(named(resource, "k8s.namespace.name"), {
				onNone: () => undefined,
				onSome: (namespace) => ({ namespace }),
			}),
		})),
		Option.map(container, (name) => ({ kind: "container", name })),
		Option.map(named(resource, "k8s.node.name"), (name) => ({ kind: "node", name })),
		Option.map(
			Option.filter(host, (name) => !Option.contains(pod, name)),
			(name) => ({ kind: "host", name }),
		),
	]
	return Arr.getSomes(targets)
}

/** `inspect_infra` over the minutes around the span, one call per entity its resource names. */
export const infraNextCalls = (output: Output): ReadonlyArray<NextCall> => {
	const startMs = output.startTime === undefined ? Number.NaN : parseWarehouseDateTime(output.startTime)
	const window = Number.isNaN(startMs)
		? undefined
		: {
				start_time: formatWarehouseDateTime(Num.subtract(startMs, INFRA_WINDOW_PAD_MS)),
				end_time: formatWarehouseDateTime(
					Num.sum(Num.sum(startMs, Math.ceil(output.durationMs ?? 0)), INFRA_WINDOW_PAD_MS),
				),
			}
	return Arr.map(output.infra ?? [], (target) =>
		doc.next(
			"inspect_infra",
			{
				kind: target.kind,
				name: target.name,
				namespace: target.namespace,
				...window,
			},
			`CPU and memory of the ${target.kind} this span ran on, around the span`,
		),
	)
}

const attributeLines = (attributes: Attributes, omitted: number | undefined, indent: string) => [
	...Arr.map(
		Rec.toEntries(attributes),
		([key, value]) =>
			`${indent}${untrustedText(key, Num.sum(MAX_NAME_CHARS, 40))}: ${untrustedText(value, Num.sum(MAX_EVENT_ATTRIBUTE_CHARS, 40))}`,
	),
	...(omitted === undefined
		? []
		: [`${indent}(+${omitted} more ${omitted === 1 ? "attribute" : "attributes"})`]),
]

/** "+12.0ms" after the span start, "-5.0ms" for an event stamped before it (clock skew). */
const offsetText = (offsetMs: number): string =>
	`${offsetMs < 0 ? "-" : "+"}${formatDurationFromMs(Math.abs(offsetMs))}`

const leftOut = (shown: number, total: number, noun: string): string =>
	shown < total
		? `${shown} of ${total} shown, ${Num.subtract(total, shown)} ${noun} left out`
		: String(total)

/** The events as one telemetry block: offset from the span start, name, then the attributes. */
export const eventBlocks = (output: Output): Array<DocBlock> => {
	const events = output.events ?? []
	if (events.length === 0) return []
	const total = output.eventCount ?? events.length
	const cut = events.length < total ? "; exception events are kept first" : ""
	return [
		doc.heading(`Events (${leftOut(events.length, total, "events")}${cut})`),
		doc.untrusted(
			Arr.join(
				Arr.flatMap(events, (event) => [
					`${offsetText(event.offsetMs)} ${untrustedText(event.name, Num.sum(MAX_NAME_CHARS, 40))}`,
					...attributeLines(event.attributes, event.omittedAttributes, "    "),
				]),
				"\n",
			),
		),
	]
}

/** The links as one telemetry block: the linked span context, then the link's attributes. */
/** How many linking spans `inspect_span` lists; the lookup says whether more exist. */
export const MAX_LINKED_FROM = 20

/** The linking spans as the output carries them: names clipped, newest first as read. */
export const boundLinkedFrom = (result: LinkedFromResult) => ({
	linkedFrom: Arr.map(result.links, (link) => ({
		traceId: clipText(link.traceId, MAX_NAME_CHARS),
		spanId: clipText(link.spanId, MAX_NAME_CHARS),
		serviceName: clipText(link.serviceName, MAX_NAME_CHARS),
		spanName: clipText(link.spanName, MAX_NAME_CHARS),
		spanKind: clipText(link.spanKind, MAX_NAME_CHARS),
		startTime: link.timestamp,
	})),
	...(result.truncated ? { linkedFromTruncated: true } : undefined),
})

/** Nothing for a span no span links to: an empty section would read as a finding. */
export const linkedFromBlocks = (output: Output): Array<DocBlock> => {
	const linking = output.linkedFrom ?? []
	if (linking.length === 0) return []
	const count = output.linkedFromTruncated === true ? `first ${linking.length}` : `${linking.length}`
	return [
		doc.heading(`Linked from (${count})`),
		doc.untrusted(
			Arr.join(
				Arr.map(
					linking,
					(link) =>
						`trace=${untrustedText(link.traceId, 64)} span=${untrustedText(link.spanId, 32)}${link.traceId === output.traceId ? " (same trace)" : ""} started=${link.startTime} service=${untrustedText(link.serviceName, 100)} kind=${untrustedText(link.spanKind, 20)} name=${untrustedText(link.spanName, 120)}`,
				),
				"\n",
			),
		),
		doc.text(
			"These spans carry a link to this one. A link is a reference the linking span's producer recorded (a consumer naming the span that produced its message, a batch naming its members): nothing verifies it, and it does not by itself show that this span caused them. Only links stored in the span links table are found, and a span contributes at most its first 128.",
		),
	]
}

export const linkBlocks = (output: Output): Array<DocBlock> => {
	const links = output.links ?? []
	if (links.length === 0) return []
	const total = output.linkCount ?? links.length
	return [
		doc.heading(`Links (${leftOut(links.length, total, "links")})`),
		doc.untrusted(
			Arr.join(
				Arr.flatMap(links, (link) => [
					`trace=${untrustedText(link.traceId, 64)} span=${untrustedText(link.spanId, 32)}${link.traceId === output.traceId ? " (same trace)" : ""}`,
					...attributeLines(link.attributes, link.omittedAttributes, "    "),
				]),
				"\n",
			),
		),
		doc.text(
			"A link points at a span that caused or relates to this one without being its parent (a queued message's producer, a batch's members).",
		),
	]
}
