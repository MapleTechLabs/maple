// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Effect UI sheet against the Foldkit one (still used by Local's trace page): same markup
// for each tab of the open sheet and for the log's own page, panels answered by the fixtures.
import { baselineHtml } from "../../parity/baseline"
import { Effect, Layer } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "../../lib/highlight"
import { View } from "@effect/ui"
import { AsyncResult } from "effect/reactivity"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { componentHtml, firstDifference } from "../../parity/render"
import type { LogRecord } from "../../ui/logs/log-row-view"
import {
	FIXTURE_ERROR_LOG,
	FIXTURE_TRACE_LOGS,
	FIXTURE_TRACE_SPANS,
	fixtureLog,
	fixtureLogs,
} from "../fixtures"
import { ListLogs, ReadTraceSpans } from "../queries"
import {
	initialSheetModel,
	LogSheet,
	LogSheetBody,
	LogSheetMessage,
	type LogSheetModel,
	type LogSheetProps,
	type LogSheetQueries,
} from "./LogSheet"

const SCOPE = { orgId: "org_parity", pinnedNamespace: null }
const traceHref = (traceId: string, _spanId: string | undefined, timestamp: string) =>
	`/traces/${traceId}?t=${encodeURIComponent(timestamp)}`

/** The panels' reads as the fixtures answer them: the trace's logs, or one side of the context. */
export const sheetFixtureLayer = Layer.mergeAll(
	ListLogs.toLayer(({ request }) =>
		Effect.succeed(
			request.traceId !== undefined
				? FIXTURE_TRACE_LOGS
				: request.order === "asc"
					? []
					: fixtureLogs(3, false),
		),
	),
	ReadTraceSpans.toLayer(() => Effect.succeed(FIXTURE_TRACE_SPANS)),
)

/** The stored Foldkit sheet, opened on a tab. */
const storedSheet = () => baselineHtml()

const props = (log: LogRecord, overrides: Partial<LogSheetProps> = {}): LogSheetProps => ({
	id: "log-detail",
	log,
	open: true,
	isPage: false,
	session: "s1",
	scope: SCOPE.orgId,
	pinnedNamespace: null,
	hasInfra: false,
	timeZone: "UTC",
	canFilter: true,
	logPagePath: "/logs/",
	traceHref,
	...overrides,
})

// Highlighted JSON is drawn once the highlighter loaded, in both frameworks.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("log sheet parity", () => {
	it("draws the open sheet on its Attributes tab like the Foldkit sheet", async () => {
		for (const log of [FIXTURE_ERROR_LOG, fixtureLog(1)]) {
			const want = await storedSheet()
			const got = await componentHtml(LogSheet, props(log), sheetFixtureLayer)
			expect(firstDifference(want, got)).toBeNull()
		}
	})

	// Intended difference: the stored trace offsets were "+2h" because the Foldkit view read the zone-less
	// trace start as local time; they now hold the zone-free offsets (+50.0ms, +123ms) of the fixed view.
	it("draws the log's own page like the Foldkit page view", async () => {
		const want = await baselineHtml()
		const got = await componentHtml(
			LogSheet,
			props(FIXTURE_ERROR_LOG, { id: "log-page", isPage: true, canFilter: false }),
			sheetFixtureLayer,
		)
		expect(firstDifference(want, got)).toBeNull()
	})
})

const TAB_QUERIES: LogSheetQueries = {
	traceLogs: AsyncResult.success(FIXTURE_TRACE_LOGS),
	traceSpans: AsyncResult.success(FIXTURE_TRACE_SPANS),
	contextBefore: AsyncResult.success(fixtureLogs(3, false)),
	contextAfter: AsyncResult.success([]),
}

/** The sheet's view at a given Model, as the component draws it in that state. */
const SheetProbe = Html.component({
	name: "SheetProbe",
	props: Schema.Struct({ model: Schema.Any }),
	model: Schema.Struct({}),
	message: LogSheetMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const model: LogSheetModel = h.props.model
		return LogSheetBody(h, model, props(FIXTURE_ERROR_LOG), TAB_QUERIES, View.text(""))
	},
})

describe("log sheet tabs parity", () => {
	it("draws the Trace, Context and Raw tabs like the Foldkit sheet", async () => {
		for (const tab of ["trace", "context", "raw"] as const) {
			const want = await storedSheet()
			const model = { ...initialSheetModel, tab, tabSession: "s1" }
			const got = await componentHtml(SheetProbe, { model }, Layer.empty)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
