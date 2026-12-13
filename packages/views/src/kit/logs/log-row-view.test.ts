import type { LogRow } from "@maple/query-client"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { LOGS_TABLE_BENCH_ROWS } from "../../fixtures/logs-table-bench-fixture"
import { type LogRowLinks, logTimeFormat, toLogRowView } from "./log-row-view"

const LINKS: LogRowLinks = {
	trace: (traceId, spanId) => `/traces/${traceId}?span=${spanId ?? "none"}`,
	log: Option.none(),
}

const ROWS = Arr.take(LOGS_TABLE_BENCH_ROWS, 1)

const traceHrefsOf = (edit: (log: LogRow) => LogRow) =>
	Arr.map(ROWS, (log) => toLogRowView(edit(log), [], logTimeFormat("UTC"), LINKS).traceHref)

describe("a row's trace link", () => {
	it("hands the app the log's span, so the trace opens on it", () => {
		expect(ROWS).toHaveLength(1)
		expect(traceHrefsOf((log) => log)).toEqual(
			Arr.map(ROWS, (log) => `/traces/${log.traceId}?span=${log.spanId}`),
		)
	})

	it("names no span for a log without one, and is absent for a log without a trace", () => {
		expect(traceHrefsOf((log) => ({ ...log, spanId: undefined }))).toEqual(
			Arr.map(ROWS, (log) => `/traces/${log.traceId}?span=none`),
		)
		expect(traceHrefsOf((log) => ({ ...log, traceId: undefined }))).toEqual([""])
	})
})
