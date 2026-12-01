// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Effect UI sheet against the Foldkit one (still used by Local's trace page): same markup
// for each tab of the open sheet and for the log's own page, panels answered by the fixtures.
import { Effect, Layer, Array as Arr, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "../../lib/highlight"
import { View } from "@effect/ui"
import { AsyncResult } from "effect/reactivity"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { componentHtml, firstDifference, foldkitHtml } from "../../parity/render"
import * as Dialog from "../../ui/dialog"
import * as Tabs from "../../ui/tabs"
import type { LogRecord } from "../../ui/logs/log-row-view"
import {
	FIXTURE_ERROR_LOG,
	FIXTURE_TRACE_LOGS,
	FIXTURE_TRACE_SPANS,
	fixtureLog,
	fixtureLogs,
} from "../fixtures"
import * as LogDetail from "../log-sheet"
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

const answered = (model: LogDetail.Model): LogDetail.Model => {
	const answers: ReadonlyArray<LogDetail.Message> = [
		...(model.traceLogs.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceLogs({
						key: model.traceLogs.key,
						result: Result.succeed(FIXTURE_TRACE_LOGS),
					}),
				]),
		...(model.traceSpans.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceSpans({
						key: model.traceSpans.key,
						result: Result.succeed(FIXTURE_TRACE_SPANS),
					}),
				]),
		...(model.contextBefore.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: model.contextBefore.key,
						side: "before",
						result: Result.succeed(fixtureLogs(3, false)),
					}),
				]),
		...(model.contextAfter.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: model.contextAfter.key,
						side: "after",
						result: Result.succeed([]),
					}),
				]),
	]
	return Arr.reduce(answers, model, (next, message) => LogDetail.update(next, message).model)
}

const foldkitSheet = (log: LogRecord, tab: number, hasInfra: boolean) => {
	const opened = LogDetail.open(
		LogDetail.init("log-detail", { logPagePath: "/logs/" }),
		log,
		SCOPE,
		hasInfra,
	).model
	// Settled open, as the browser shows it once the entry transition ran.
	const settled = { ...opened, dialog: Dialog.init(opened.dialog.id, "sheet", { isOpen: true }) }
	const clicked =
		tab === 0
			? settled
			: LogDetail.update(
					settled,
					LogDetail.Message.GotTabsMessage({ message: Tabs.Message.ClickedTab({ index: tab }) }),
				).model
	// The tab as selected, without the click's slide direction (a fresh Tabs in the other framework).
	const tabbed = {
		...clicked,
		tabs: Tabs.init({ idBase: 900, values: clicked.tabs.values, selected: clicked.tabs.selected }),
	}
	const model = answered(tabbed)
	return foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "sheet",
			model,
			view: LogDetail.view,
			viewInputs: {
				timeZone: "UTC",
				canFilter: true,
				traceHref,
				...(hasInfra && { infraTab: () => h.div([], ["infra"]) }),
			},
			toParentMessage: (message) => message,
		}),
	)
}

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
			const want = await foldkitSheet(log, 0, false)
			const got = await componentHtml(LogSheet, props(log), sheetFixtureLayer)
			expect(firstDifference(want, got)).toBeNull()
		}
	})

	it("draws the log's own page like the Foldkit page view", async () => {
		const shown = answered(
			LogDetail.show(
				LogDetail.init("log-page", { isPage: true, logPagePath: "/logs/" }),
				FIXTURE_ERROR_LOG,
				SCOPE,
			).model,
		)
		const want = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: shown,
				view: LogDetail.pageView,
				viewInputs: { timeZone: "UTC", traceHref },
				toParentMessage: (message) => message,
			}),
		)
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
		for (const [index, tab] of [
			[1, "trace"],
			[2, "context"],
			[3, "raw"],
		] as const) {
			const want = await foldkitSheet(FIXTURE_ERROR_LOG, index, false)
			const model = { ...initialSheetModel, tab, tabSession: "s1" }
			const got = await componentHtml(SheetProbe, { model }, Layer.empty)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
