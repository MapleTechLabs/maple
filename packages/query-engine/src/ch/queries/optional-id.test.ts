import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Array as Arr } from "effect"
import { compile } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	errorDetailSpanlessOccurrencesQuery,
	errorFingerprintOccurrencesQuery,
	errorGroupingSamplesQuery,
	errorIssueSampleTracesQuery,
} from "./errors"

// An occurrence recorded off a log stores '' for its span id (and its trace id when the
// record had no trace context). These readers decode that as `None` beside a normal row.

const params = {
	orgId: OrgId.make("org_1"),
	startTime: DateTime.makeUnsafe("2024-01-01T00:00:00Z"),
	endTime: DateTime.makeUnsafe("2024-01-02T00:00:00Z"),
}

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"

const idsOf = (
	rows: ReadonlyArray<{ readonly traceId: Option.Option<string>; readonly spanId: Option.Option<string> }>,
) => Arr.map(rows, (row) => [Option.getOrNull(row.traceId), Option.getOrNull(row.spanId)])

describe("error readers over an occurrence with no span", () => {
	it.effect("errorIssueSampleTracesQuery", () =>
		Effect.gen(function* () {
			const row = (traceId: string, spanId: string) => ({
				traceId,
				spanId,
				serviceName: "api",
				timestamp: "2024-01-01 10:00:01",
				exceptionMessage: "boom",
				durationMicros: spanId === "" ? "0" : "12",
				deploymentEnv: "production",
				serviceVersion: "",
				userId: "",
			})
			const compiled = yield* compile(errorIssueSampleTracesQuery({ fingerprintHashes: ["1"] }), params)
			const rows = yield* compiled.decodeRows([row(TRACE, SPAN), row(TRACE, ""), row("", "")])
			expect(idsOf(rows)).toEqual([
				[TRACE, SPAN],
				[TRACE, null],
				[null, null],
			])
		}),
	)

	it.effect("errorFingerprintOccurrencesQuery", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(
				errorFingerprintOccurrencesQuery({ fingerprintHashes: ["1", "2"] }),
				params,
			)
			const rows = yield* compiled.decodeRows([
				{ fingerprintHash: "1", traceId: TRACE, spanId: SPAN },
				{ fingerprintHash: "2", traceId: "", spanId: "" },
			])
			expect(idsOf(rows)).toEqual([
				[TRACE, SPAN],
				[null, null],
			])
		}),
	)

	it.effect("errorGroupingSamplesQuery", () =>
		Effect.gen(function* () {
			const row = (fingerprintHash: string, traceId: string, spanId: string) => ({
				fingerprintHash,
				serviceName: "api",
				serviceVersion: "",
				timestamp: "2024-01-01 10:00:01",
				traceId,
				spanId,
				exceptionType: "TypeError",
				statusMessage: "boom",
				exceptionStacktrace: "TypeError: boom\n    at a (src/a.ts:1:1)",
			})
			const compiled = yield* compile(
				errorGroupingSamplesQuery({ fingerprintHashes: ["1", "2"] }),
				params,
			)
			const rows = yield* compiled.decodeRows([row("1", TRACE, SPAN), row("2", "", "")])
			expect(idsOf(rows)).toEqual([
				[TRACE, SPAN],
				[null, null],
			])
		}),
	)

	it.effect("errorDetailSpanlessOccurrencesQuery reads only rows with no span", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(
				errorDetailSpanlessOccurrencesQuery({ fingerprintHash: "42" }),
				params,
			)
			expect(compiled.sql).toContain("toString(error_events.SpanId) = ''")
			const row = (traceId: string) => ({
				timestamp: "2024-01-01 10:00:01",
				traceId,
				serviceName: "api",
				errorLabel: "TypeError",
				exceptionType: "TypeError",
				exceptionMessage: "boom",
			})
			const rows = yield* compiled.decodeRows([row(TRACE), row("")])
			expect(Arr.map(rows, (r) => Option.getOrNull(r.traceId))).toEqual([TRACE, null])
		}),
	)
})
