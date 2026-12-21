import { ingestHeaders, sdkHint } from "@maple/browser-session"
import { ROOT_CONTEXT, trace } from "@opentelemetry/api"
import type { ResolvedConfig } from "../config"
import { ConsentExporter } from "../consent"
import { attachLogSink, detachLogSink } from "../logs"
import { newestFirstOnExit, OtlpExporter } from "../otlp"
import { BatchLogRecordProcessor, LoggerProvider, type ReadableLogRecord } from "../sdk/logs"
import { JsonLogsSerializer } from "../sdk/otlp-json-logs"
import { resourceAttributes } from "../tracing"
import { SDK_NAME, SDK_VERSION } from "../version"

/** Start the logs pipeline and drain the eager queue into it. Returns a shutdown. */
export function startLogs(
	config: ResolvedConfig,
	stashOffline?: (logs: ReadableLogRecord[]) => void,
	headers: Record<string, string> = ingestHeaders({
		ingestKey: config.ingestKey,
		sdk: sdkHint(SDK_NAME, SDK_VERSION),
	}),
): () => Promise<void> {
	const otlp = new OtlpExporter(`${config.endpoint}/v1/logs`, headers, JsonLogsSerializer, stashOffline)
	// Set from `pagehide` until that flush settles: the processor exports a few
	// microtasks after the event, so the unload has to be remembered for it.
	let leaving = false
	const exporter = new ConsentExporter(
		newestFirstOnExit(otlp, JsonLogsSerializer, 0, () => leaving),
		(log) => log.hrTime,
	)
	// The browser processor flushes on `visibilitychange → hidden` itself, but listens
	// for `pagehide` on the document, where it never fires. Registered after the
	// tracing listener, so the spans' flush goes first and leaves room for this one.
	const onPageHide = (): void => {
		leaving = true
		void provider
			.forceFlush()
			.catch(() => {})
			.finally(() => {
				leaving = false
			})
	}
	const canListen = typeof window !== "undefined" && typeof window.addEventListener === "function"
	if (canListen) window.addEventListener("pagehide", onPageHide)
	const provider = new LoggerProvider({
		resource: { attributes: resourceAttributes(config) },
		processors: [new BatchLogRecordProcessor({ exporter, scheduledDelayMillis: 2_000 })],
	})
	const logger = provider.getLogger(SDK_NAME, SDK_VERSION)
	attachLogSink((record) =>
		logger.emit({
			...(record.eventName === undefined ? undefined : { eventName: record.eventName }),
			severityNumber: record.severityNumber,
			severityText: record.severityText,
			...(record.body === undefined ? undefined : { body: record.body }),
			attributes: record.attributes,
			timestamp: record.timestamp,
			context: record.link ? trace.setSpanContext(ROOT_CONTEXT, record.link) : ROOT_CONTEXT,
		}),
	)
	return async () => {
		if (canListen) window.removeEventListener("pagehide", onPageHide)
		detachLogSink()
		await provider.shutdown()
	}
}
