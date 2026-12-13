import { configurePrivacy, resetConsentForTests, setConsent } from "@maple/browser-session"
import { Gen, Oracle } from "@maple/oracle"
import { type Span, trace } from "@opentelemetry/api"
import { Arbitrary, Effect, Function, Schema } from "effect"
import { vi } from "vitest"
import { resolveConfig } from "./config"
import { startLogs } from "./deferred/logs"
import { emitLog, resetLogsForTests } from "./logs"
import { setupTracing } from "./tracing"

const actions = ["grant", "deny", "start", "end", "log", "attach", "backdated"] as const
type History = ReadonlyArray<(typeof actions)[number]>

// Only the uninterrupted allowed suffix at shutdown can contribute.
// The logger becoming ready has no bearing on whether a record belongs to that suffix.
function expected(history: History) {
	const spans: string[] = []
	const logs: string[] = []
	const open: string[] = []
	const firstGrant = history.indexOf("grant", history.lastIndexOf("deny") + 1)
	for (const [index, action] of history.entries()) {
		if (firstGrant < 0 || index < firstGrant) continue
		if (action === "start") open.push(String(index))
		if (action === "end") {
			const name = open.pop()
			if (name !== undefined) spans.push(name)
		}
		if (action === "log") logs.push(String(index))
	}
	return { spans, logs }
}

const readSpans = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			resourceSpans: Schema.Array(
				Schema.Struct({
					scopeSpans: Schema.Array(
						Schema.Struct({ spans: Schema.Array(Schema.Struct({ name: Schema.String })) }),
					),
				}),
			),
		}),
	),
)
const readLogs = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			resourceLogs: Schema.Array(
				Schema.Struct({
					scopeLogs: Schema.Array(
						Schema.Struct({
							logRecords: Schema.Array(
								Schema.Struct({
									body: Schema.Struct({ stringValue: Schema.String }),
								}),
							),
						}),
					),
				}),
			),
		}),
	),
)

const NOW_SECONDS = 1_800_000_000
const config = resolveConfig({
	serviceName: "web",
	endpoint: "https://collector.test",
	tracing: { instrumentFetch: false, instrumentXhr: false },
})

/** How the driver grants, revokes and logs: as callers do, or with a planted slip. */
interface Steps {
	readonly grant: () => void
	readonly deny: () => void
	readonly log: (body: string, attached: boolean) => void
}
const callerSteps: Steps = {
	grant: () => setConsent(true),
	deny: () => setConsent(false),
	log: (body) => emitLog({ body, severityNumber: 9, severityText: "INFO" }),
}

async function capture(history: History, steps: Steps = callerSteps) {
	const spans: string[] = []
	const logs: string[] = []
	const open: Span[] = []
	const clock = vi.spyOn(Date, "now").mockReturnValue(NOW_SECONDS * 1_000)
	const bodies: Array<{ url: string; json: string }> = []
	const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const body = init?.body
		bodies.push({
			url: url instanceof Request ? url.url : url.toString(),
			json: body instanceof Uint8Array ? new TextDecoder().decode(body) : "",
		})
		return new Response(null)
	})
	try {
		configurePrivacy({ requireConsent: true, persistence: "memory" })
		const stopTracing = setupTracing(config)
		const tracer = trace.getTracer("oracle")
		let stopLogs: (() => Promise<void>) | undefined
		try {
			for (const [index, action] of history.entries()) {
				switch (action) {
					case "grant":
						steps.grant()
						break
					case "deny":
						steps.deny()
						break
					case "start":
						open.push(tracer.startSpan(String(index)))
						break
					case "end":
						open.pop()?.end()
						break
					case "backdated":
						tracer.startSpan(String(index), { startTime: [NOW_SECONDS - 1, 999_999_999] }).end()
						break
					case "log":
						steps.log(String(index), stopLogs !== undefined)
						break
					case "attach":
						stopLogs ??= startLogs(config)
						break
				}
			}
		} finally {
			await Promise.all([stopTracing(), (stopLogs ?? startLogs(config))()])
		}
		for (const { url, json } of bodies) {
			if (url.endsWith("/v1/traces")) {
				for (const r of readSpans(json).resourceSpans)
					for (const s of r.scopeSpans) for (const span of s.spans) spans.push(span.name)
			} else {
				for (const r of readLogs(json).resourceLogs)
					for (const s of r.scopeLogs)
						for (const log of s.logRecords) logs.push(log.body.stringValue)
			}
		}
		return { spans, logs }
	} finally {
		transport.mockRestore()
		clock.mockRestore()
		resetLogsForTests()
		resetConsentForTests()
	}
}

const mutant = (name: string, slip: Partial<Steps>) => ({
	name,
	run: (history: History) => Effect.promise(() => capture(history, { ...callerSteps, ...slip })),
})

Oracle.test(
	Oracle.law({
		id: "browser-current-consent",
		statement:
			"For every consent history, shutdown sends exactly the completed spans and logs captured under the current grant, in order per signal.",
		authority: "PrivacyOptions.requireConsent and consentAllowedSince in @maple/browser-session",
		limits: "One clock tick, one tracer, LIFO span ends, no network failures.",
		histories: {
			arbitrary: Arbitrary.array(Gen.pick(actions), { maxLength: 32 }),
			constructed: [
				{ name: "one nanosecond early", history: ["grant", "backdated", "start", "end"] },
				{ name: "crossing", history: ["start", "grant", "end", "start", "end"] },
				{ name: "early queue", history: ["grant", "log", "deny", "grant", "log", "attach"] },
				{
					name: "batch",
					history: [
						"attach",
						"grant",
						"log",
						"start",
						"end",
						"deny",
						"grant",
						"log",
						"start",
						"end",
					],
				},
				{ name: "repeat grant", history: ["grant", "start", "log", "grant", "end"] },
			],
		},
		resolve: Function.identity<History>,
		model: expected,
		run: (history) => Effect.promise(() => capture(history)),
		check: (_history, actual, model) => Oracle.differs("sent", actual, model),
		mutants: [
			mutant("every grant restarts the window", {
				grant: () => {
					setConsent(false)
					setConsent(true)
				},
			}),
			mutant("a revoke ignored", { deny: () => {} }),
			mutant("logs before the logger attaches dropped", {
				log: (body, attached) => {
					if (attached) callerSteps.log(body, attached)
				},
			}),
		],
		calibrations: [
			{
				name: "pre-grant span",
				history: "crossing",
				corrupt: (sent) => ({ ...sent, spans: ["0", ...sent.spans] }),
			},
			{
				name: "discarded current log",
				history: "early queue",
				corrupt: (sent) => ({ ...sent, logs: [] }),
			},
		],
	}),
)
