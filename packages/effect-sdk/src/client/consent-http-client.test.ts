// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
import { afterEach, describe, expect, it, vi } from "vitest"
import { configurePrivacy, resetConsentForTests, setConsent } from "@maple/browser-session"
import { HttpClientRequest } from "effect/http"
import { filterOtlpRequestForConsent } from "./consent-http-client.js"
import { Array as Arr } from "effect"

const traceRequest = (spans: Array<{ name: string; startTimeUnixNano: string }>) =>
	HttpClientRequest.post("https://collector.test/v1/traces").pipe(
		HttpClientRequest.bodyJsonUnsafe({
			resourceSpans: [{ scopeSpans: [{ spans }] }],
		}),
	)

interface ReadSpan {
	readonly name: string
	readonly startTimeUnixNano?: unknown
}
interface ReadOtlpBody {
	readonly resourceSpans: ReadonlyArray<{
		readonly scopeSpans: ReadonlyArray<{ readonly spans: ReadonlyArray<ReadSpan> }>
	}>
}

const readJson = (request: HttpClientRequest.HttpClientRequest): ReadOtlpBody => {
	if (request.body._tag !== "Uint8Array") throw new Error("expected JSON body")
	return JSON.parse(new TextDecoder().decode(request.body.body)) as ReadOtlpBody
}

afterEach(() => {
	setConsent(false)
	resetConsentForTests()
	vi.useRealTimers()
})

describe("consent OTLP transport", () => {
	it("drops every request while denied", () => {
		configurePrivacy({ requireConsent: true })
		expect(filterOtlpRequestForConsent(traceRequest([]), true)).toBeUndefined()
	})

	it("removes spans captured before the current grant", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-08-02T12:00:00Z"))
		configurePrivacy({ requireConsent: true })
		const beforeGrant = BigInt(Date.now() - 1_000) * 1_000_000n
		setConsent(true)
		const afterGrant = BigInt(Date.now() + 1) * 1_000_000n
		const filtered = filterOtlpRequestForConsent(
			traceRequest([
				{ name: "before", startTimeUnixNano: beforeGrant.toString() },
				{ name: "after", startTimeUnixNano: afterGrant.toString() },
			]),
			true,
		)

		expect(filtered).toBeDefined()
		const spans = Arr.getUnsafe(Arr.getUnsafe(readJson(filtered!).resourceSpans, 0).scopeSpans, 0).spans
		expect(Arr.map(spans, (span) => span.name)).toEqual(["after"])
	})

	it("removes spans from a previous grant after a revoke/re-grant cycle", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-08-02T12:00:00Z"))
		configurePrivacy({ requireConsent: true })
		setConsent(true)
		const duringFirstGrant = BigInt(Date.now() + 1) * 1_000_000n

		setConsent(false)
		vi.advanceTimersByTime(60_000)
		setConsent(true)
		const afterReGrant = BigInt(Date.now() + 1) * 1_000_000n

		// A revoke is a request to forget, so the re-grant must not release what
		// the earlier grant produced — the boundary moves forward, it does not
		// reopen.
		const filtered = filterOtlpRequestForConsent(
			traceRequest([
				{ name: "first-grant", startTimeUnixNano: duringFirstGrant.toString() },
				{ name: "second-grant", startTimeUnixNano: afterReGrant.toString() },
			]),
			true,
		)

		expect(filtered).toBeDefined()
		const spans = Arr.getUnsafe(Arr.getUnsafe(readJson(filtered!).resourceSpans, 0).scopeSpans, 0).spans
		expect(Arr.map(spans, (span) => span.name)).toEqual(["second-grant"])
	})

	it("drops serialized signals whose timestamp cannot distinguish two grants in the same millisecond", () => {
		vi.useFakeTimers({ now: 1_800_000_000_000 })
		configurePrivacy({ requireConsent: true })
		setConsent(true)
		const sameTick = BigInt(Date.now()) * 1_000_000n
		const old = traceRequest([{ name: "before", startTimeUnixNano: String(sameTick + 999_999n) }])
		const logs = HttpClientRequest.post("https://collector.test/v1/logs").pipe(
			HttpClientRequest.bodyJsonUnsafe({
				resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: String(sameTick) }] }] }],
			}),
		)
		setConsent(false)
		setConsent(true)
		expect(filterOtlpRequestForConsent(old, true)).toBeUndefined()
		expect(filterOtlpRequestForConsent(logs, true)).toBeUndefined()
		expect(
			filterOtlpRequestForConsent(
				traceRequest([
					{
						name: "after",
						startTimeUnixNano: String(sameTick + 1_000_000n),
					},
				]),
				true,
			),
		).toBeDefined()
	})

	it("applies a gate enabled by another SDK after this exporter started", () => {
		configurePrivacy(undefined)
		const old = traceRequest([{ name: "before", startTimeUnixNano: "1" }])
		expect(filterOtlpRequestForConsent(old, false)).toBe(old)
		configurePrivacy({ requireConsent: true })
		setConsent(true)
		expect(filterOtlpRequestForConsent(old, false)).toBeUndefined()
		const metrics = HttpClientRequest.post("https://collector.test/v1/metrics").pipe(
			HttpClientRequest.bodyJsonUnsafe({ resourceMetrics: [] }),
		)
		expect(filterOtlpRequestForConsent(metrics, false)).toBeUndefined()
	})

	it("fails closed for cumulative metrics under explicit consent gating", () => {
		configurePrivacy({ requireConsent: true })
		setConsent(true)
		const request = HttpClientRequest.post("https://collector.test/v1/metrics").pipe(
			HttpClientRequest.bodyJsonUnsafe({ resourceMetrics: [] }),
		)
		expect(filterOtlpRequestForConsent(request, true)).toBeUndefined()
	})
})
