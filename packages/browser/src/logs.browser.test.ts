// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { resetConsentForTests, setConsent } from "@maple/browser-session"
import { context, trace } from "@opentelemetry/api"
import type { ReadableLogRecord } from "./sdk/logs"
import type { ReadableSpan } from "./sdk/span"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const exportedSpans: ReadableSpan[] = []
const exportedLogs: ReadableLogRecord[] = []
const exporter = <T>(sink: T[]) =>
	class {
		export(items: T[], callback: (result: { code: number }) => void): void {
			sink.push(...items)
			callback({ code: 0 })
		}
		forceFlush(): Promise<void> {
			return Promise.resolve()
		}
		shutdown(): Promise<void> {
			return Promise.resolve()
		}
	}
vi.mock("./otlp", async (original) => {
	const Spans = exporter(exportedSpans)
	const Logs = exporter(exportedLogs)
	return {
		...(await original<typeof import("./otlp")>()),
		OtlpExporter: function (url: string) {
			return url.endsWith("/v1/logs") ? new Logs() : new Spans()
		},
	}
})

const { MapleBrowser } = await import("./index")
const { resetLogsForTests } = await import("./logs")
const { resetNavigationForTests } = await import("./navigation")
const { resetReportedErrorsForTests } = await import("./errors")

type InitConfig = Parameters<typeof MapleBrowser.init>[0]
const BASE: InitConfig = {
	ingestKey: "k",
	serviceName: "web",
	endpoint: "https://ingest.test",
	replay: { enabled: false },
	tracing: { instrumentFetch: false },
	// Covered in web-vitals.browser.test.ts; vitals report once per page and would leak across tests.
	webVitals: false,
}

/** Document timing spans (`documentFetch`, `dns`, ...) are covered by their own tests. */
const TIMING_SPANS = new Set([
	"documentFetch",
	"dns",
	"connect",
	"request",
	"response",
	"domProcessing",
	"loadEvent",
])
const spanNames = () => exportedSpans.filter((span) => !TIMING_SPANS.has(span.name)).map((span) => span.name)

let handle: ReturnType<typeof MapleBrowser.init> | undefined
const stop = async (): Promise<void> => {
	await handle?.shutdown()
	handle = undefined
}

beforeEach(() => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("{}")),
	)
})

afterEach(async () => {
	await stop()
	exportedSpans.length = 0
	exportedLogs.length = 0
	vi.unstubAllGlobals()
	resetConsentForTests()
	resetLogsForTests()
	resetNavigationForTests()
	resetReportedErrorsForTests()
	MapleBrowser.identify(undefined)
	trace.disable()
	context.disable()
})

describe("MapleBrowser.logger", () => {
	it("exports log records with severity, attributes, session and user", async () => {
		handle = MapleBrowser.init({ ...BASE, user: { id: "user_1" } })
		MapleBrowser.logger.warn("cart went stale", { "cart.items": 3 })
		await stop()

		expect(exportedLogs).toHaveLength(1)
		const [log] = exportedLogs
		expect(log?.body).toBe("cart went stale")
		expect(log?.severityText).toBe("WARN")
		expect(log?.severityNumber).toBe(13)
		expect(log?.attributes["cart.items"]).toBe(3)
		expect(log?.attributes["user.id"]).toBe("user_1")
		expect(typeof log?.attributes["session.id"]).toBe("string")
		expect(log?.resource.attributes["service.name"]).toBe("web")
	})

	it("links a record to the span active when it was logged", async () => {
		handle = MapleBrowser.init(BASE)
		const tracer = trace.getTracer("test")
		const spanContext = tracer.startActiveSpan("work", (span) => {
			MapleBrowser.logger.info("inside")
			span.end()
			return span.spanContext()
		})
		await stop()

		expect(exportedLogs[0]?.spanContext?.traceId).toBe(spanContext.traceId)
		expect(exportedLogs[0]?.spanContext?.spanId).toBe(spanContext.spanId)
	})

	it("keeps records logged before init and exports them once it runs", async () => {
		MapleBrowser.logger.info("early")
		// As an app does while its login is still loading.
		MapleBrowser.identify(undefined)
		MapleBrowser.identify({ id: "user_1" })
		handle = MapleBrowser.init(BASE)
		const { sessionId } = handle
		await stop()
		expect(exportedLogs.map((log) => log.body)).toEqual(["early"])
		// It belongs to the session it was logged in, though that had no id yet.
		expect(exportedLogs[0]?.attributes["session.id"]).toBe(sessionId)
		expect(exportedLogs[0]?.attributes["user.id"]).toBe("user_1")
	})

	it("keeps the user a record was logged under when another signs in before init", async () => {
		MapleBrowser.identify({ id: "user_1" })
		MapleBrowser.logger.info("first")
		MapleBrowser.identify({ id: "user_2" })
		MapleBrowser.logger.info("second")
		handle = MapleBrowser.init(BASE)
		await stop()
		expect(exportedLogs.map((log) => log.attributes["user.id"])).toEqual(["user_1", "user_2"])
	})

	it("keeps a record logged while signed out without a user when another signs in before init", async () => {
		MapleBrowser.identify({ id: "user_1" })
		MapleBrowser.logger.info("first")
		MapleBrowser.identify(undefined)
		MapleBrowser.logger.info("signed out")
		MapleBrowser.identify({ id: "user_2" })
		MapleBrowser.logger.info("second")
		handle = MapleBrowser.init(BASE)
		const { sessionId } = handle
		await stop()
		expect(exportedLogs.map((log) => log.attributes["user.id"])).toEqual(["user_1", undefined, "user_2"])
		expect(exportedLogs.map((log) => log.attributes["session.id"])).toEqual(Array(3).fill(sessionId))
	})

	it("flushes queued records when the page is left, without waiting for the batch timer", async () => {
		handle = MapleBrowser.init(BASE)
		// The pipeline attaches once the deferred chunk lands.
		await import("./deferred")
		await new Promise((resolve) => setTimeout(resolve, 0))
		MapleBrowser.logger.info("leaving")
		window.dispatchEvent(new Event("pagehide"))
		// Well inside the processor's 2s batch delay.
		await vi.waitFor(() => expect(exportedLogs.map((log) => log.body)).toContain("leaving"), {
			timeout: 1_000,
		})
	})

	it("drops records while consent is withheld", async () => {
		handle = MapleBrowser.init({ ...BASE, privacy: { requireConsent: true } })
		MapleBrowser.logger.info("before consent")
		setConsent(true)
		MapleBrowser.logger.info("after consent")
		await stop()
		expect(exportedLogs.map((log) => log.body)).toEqual(["after consent"])
	})
})

describe("tracing.sampleRate", () => {
	it("drops an unsampled session's spans but still exports its errors", async () => {
		handle = MapleBrowser.init({ ...BASE, tracing: { instrumentFetch: false, sampleRate: 0 } })
		MapleBrowser.startNavigation("/a")
		const error = new Error("boom")
		await MapleBrowser.traced("loader", async () => {}).catch(() => {})
		MapleBrowser.endNavigation("/a")
		MapleBrowser.captureException(error)
		await stop()

		expect(spanNames()).toEqual(["exception"])
		expect(exportedSpans[0]?.parentSpanContext).toBeUndefined()
	})

	it("still exports a failure inside an unsampled traced() call, as its own error span", async () => {
		handle = MapleBrowser.init({ ...BASE, tracing: { instrumentFetch: false, sampleRate: 0 } })
		const error = new Error("loader failed")
		await expect(
			MapleBrowser.traced("loader /a", async () => {
				throw error
			}),
		).rejects.toBe(error)
		// Rethrown to the app, then reported again by a boundary: still one error.
		MapleBrowser.captureException(error)
		await stop()
		expect(exportedSpans.map((span) => span.name)).toEqual(["loader /a"])
		expect(exportedSpans[0]?.events.some((event) => event.name === "exception")).toBe(true)
	})

	it("exports everything at the default rate, with no sampling weight", async () => {
		handle = MapleBrowser.init(BASE)
		MapleBrowser.startNavigation("/a")
		MapleBrowser.endNavigation("/a")
		await stop()
		expect(spanNames()).toEqual(["pageload /a"])
		expect(exportedSpans[0]?.spanContext().traceState).toBeUndefined()
	})
})
