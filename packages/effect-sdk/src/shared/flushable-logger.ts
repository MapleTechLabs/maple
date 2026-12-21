// Buffer-backed OTLP logger (platform-agnostic)
//
// Pure Logger that pushes OTLP-shaped log records into a caller-owned buffer.
// Same pattern as the tracer — URL/resource/headers are resolved by the caller
// at flush time, not at construction time.
import type { SignalLogRecord } from "@maple/sdk-core"
import {
	Array as Arr,
	Cause,
	DateTime,
	Layer,
	type LogLevel,
	Logger,
	Number as Num,
	Record as Rec,
	References,
	Option,
} from "effect"
import * as OtlpResource from "effect/observability/OtlpResource"
import { type CaptureEvent, type CaptureState, holdsItems, nextCapture } from "./capture-state.js"
import { millisToNanos, nowMillis } from "./time.js"

export interface LogBuffer {
	readonly loggerLayer: Layer.Layer<never>
	readonly drain: () => Array<LogRecord>
	/** Bumped on every purge; a batch drained under an older epoch is not taken back. */
	readonly epoch: () => number
	readonly restore: (items: ReadonlyArray<LogRecord>, drainedAt: number) => void
	/** Buffer a record that did not come through an Effect logger, e.g. a web vital. */
	readonly push: (record: SignalLogRecord) => void
	readonly setDisabled: (value: boolean) => void
	/** Refuse new records but keep the buffered ones for the final drain. */
	readonly seal: () => void
	readonly size: () => number
}

const MAX_BUFFER = 10_000

/** `excludeLogSpans` is forwarded from optional SDK config, so undefined means the default. */
export const makeLogBuffer = (
	options: {
		readonly excludeLogSpans?: boolean | undefined
		/** Called with the number of records dropped because the buffer was full. */
		readonly onFull?: ((count: number) => void) | undefined
	} = {},
): LogBuffer => {
	let buffer: Array<LogRecord> = []
	let capture: CaptureState = "Open"
	let epoch = 0
	const transition = (event: CaptureEvent): void => {
		capture = nextCapture(capture, event)
		if (holdsItems(capture)) return
		buffer = []
		epoch = Num.increment(epoch)
	}
	const excludeLogSpans = options.excludeLogSpans ?? false

	const logger = Logger.make<unknown, void>((logOptions) => {
		if (capture !== "Open") return
		if (buffer.length >= MAX_BUFFER) return options.onFull?.(1)
		buffer.push(makeLogRecord(logOptions, excludeLogSpans))
	})

	return {
		loggerLayer: Logger.layer([logger], { mergeWithExisting: true }),
		drain: () => {
			const items = buffer
			buffer = []
			return items
		},
		epoch: () => epoch,
		restore: (items, drainedAt) => {
			if (!holdsItems(capture) || drainedAt !== epoch || items.length === 0) return
			const merged = [...items, ...buffer]
			buffer = merged.slice(0, MAX_BUFFER)
			options.onFull?.(Num.subtract(merged.length, buffer.length))
		},
		push: (record) => {
			if (capture !== "Open") return
			if (buffer.length >= MAX_BUFFER) return options.onFull?.(1)
			buffer.push(fromSignalRecord(record))
		},
		setDisabled: (value) => transition(value ? "disable" : "enable"),
		seal: () => transition("seal"),
		size: () => buffer.length,
	}
}

// Log record conversion (adapted from `effect/observability/OtlpLogger`)

const makeLogRecord = (logOptions: Logger.Options<unknown>, excludeLogSpans: boolean): LogRecord => {
	const timestamp = DateTime.toEpochMillis(DateTime.fromDateUnsafe(logOptions.date))
	const nanosString = String(millisToNanos(timestamp))

	const attributes = OtlpResource.entriesToAttributes(
		Rec.toEntries(logOptions.fiber.getRef(References.CurrentLogAnnotations)),
	)
	attributes.push({ key: "fiberId", value: { intValue: logOptions.fiber.id } })
	if (!excludeLogSpans) {
		for (const [label, startTime] of logOptions.fiber.getRef(References.CurrentLogSpans)) {
			attributes.push({
				key: `logSpan.${label}`,
				value: { stringValue: `${Num.subtract(timestamp, startTime)}ms` },
			})
		}
	}
	if (logOptions.cause.reasons.length > 0) {
		attributes.push({ key: "log.error", value: { stringValue: Cause.pretty(logOptions.cause) } })
	}

	const message = Arr.ensure(logOptions.message)

	const record: LogRecord = {
		severityNumber: logLevelToSeverityNumber(logOptions.logLevel),
		severityText: logOptions.logLevel,
		timeUnixNano: nanosString,
		observedTimeUnixNano: nanosString,
		attributes,
		body: OtlpResource.unknownToAttributeValue(message.length === 1 ? message[0] : message),
		droppedAttributesCount: 0,
	}

	const currentSpan = logOptions.fiber.cache.span
	if (currentSpan) {
		record.traceId = currentSpan.traceId
		record.spanId = currentSpan.spanId
	}

	return record
}

const fromSignalRecord = (record: SignalLogRecord): LogRecord => {
	const nanos = String(millisToNanos(Num.round(record.timestamp ?? nowMillis(), 0)))
	return {
		...Option.match(Option.fromUndefinedOr(record.eventName), {
			onNone: () => undefined,
			onSome: (eventName) => ({ eventName }),
		}),
		severityNumber: record.severityNumber,
		severityText: record.severityText,
		timeUnixNano: nanos,
		observedTimeUnixNano: nanos,
		attributes: OtlpResource.entriesToAttributes(Rec.toEntries(record.attributes ?? {})),
		...Option.match(Option.fromUndefinedOr(record.body), {
			onNone: () => undefined,
			onSome: (body) => ({ body: { stringValue: body } }),
		}),
		droppedAttributesCount: 0,
		...Option.match(Option.fromUndefinedOr(record.link), {
			onNone: () => undefined,
			onSome: (link) => ({ traceId: link.traceId, spanId: link.spanId, flags: link.traceFlags }),
		}),
	}
}

const logLevelToSeverityNumber = (logLevel: LogLevel.LogLevel): number => {
	switch (logLevel) {
		case "Trace":
			return 1
		case "Debug":
			return 5
		case "Info":
			return 9
		case "Warn":
			return 13
		case "Error":
			return 17
		case "Fatal":
			return 21
		default:
			return 0
	}
}

// OTLP wire types

export interface LogRecord {
	eventName?: string
	timeUnixNano: string
	observedTimeUnixNano: string
	severityNumber?: number
	severityText?: string
	body?: OtlpResource.AnyValue
	attributes: Array<OtlpResource.KeyValue>
	droppedAttributesCount: number
	traceId?: string
	spanId?: string
	flags?: number
}
