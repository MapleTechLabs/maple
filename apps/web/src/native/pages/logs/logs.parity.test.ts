// Baselines: the Foldkit /logs page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as LogsExplorer from "@maple/views/logs/explorer"
import * as LogDetail from "@maple/views/logs/log-sheet"
import type { LogFacets, LogsSearchPage, LogVolumeBucket } from "@maple/views/logs/log-source"
import {
	FIXTURE_ATTRIBUTE_KEYS,
	FIXTURE_ERROR_LOG,
	FIXTURE_FACETS,
	FIXTURE_NOW_MS,
	FIXTURE_TRACE_LOGS,
	FIXTURE_TRACE_SPANS,
	FIXTURE_VOLUME,
	FIXTURE_WINDOW,
	fixtureLogs,
} from "@maple/views/logs/fixtures"
import { foldkitHtml } from "@maple/views/parity/render"
import * as LogsStream from "@maple/views/ui/logs/logs-stream"
import * as Tabs from "@maple/views/ui/tabs"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import * as Dialog from "@maple/views/ui/dialog"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { savedView, viewsDriver } from "../../../page/kit/saved-views/test-views"
import type * as SavedViews from "../../../page/kit/saved-views"
import type { Search } from "../../../page/logs/list/derive"
import { Message } from "../../../page/logs/list/message"
import type { Model } from "../../../page/logs/list/model"
import { init, update } from "../../../page/logs/list/update"
import { view } from "../../../page/logs/list/view"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const PINNED: PageContext = { ...CONTEXT, pinnedNamespace: "shop" }
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

const ex = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })
const step = (context: PageContext) => (model: Model, message: Message) =>
	update(model, message, context).model

const html = (model: Model, context: PageContext) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

/** Entered on `search`, its window resolved and its rail mounted: every read in flight. */
const windowed = (search: Search = {}, context: PageContext = CONTEXT): Model =>
	Arr.reduce(
		[
			Message.CompletedResolveWindow({ window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW_MS, mode: "Load" }),
			ex(LogsExplorer.Message.MountedFilterRail()),
		],
		init({ search }, context).model,
		step(context),
	)

type Answers = Readonly<{
	list?: Result.Result<LogsSearchPage, LoadFailure>
	facets?: Result.Result<LogFacets, LoadFailure>
	volume?: Result.Result<ReadonlyArray<LogVolumeBucket>, LoadFailure>
	presence?: "present" | "absent"
}>

const answered = (model: Model, answers: Answers, context: PageContext = CONTEXT): Model => {
	const { explorer } = model
	const messages: ReadonlyArray<Message> = [
		...(answers.list === undefined
			? []
			: [
					ex(
						LogsExplorer.Message.CompletedFetchFirstPage({
							key: explorer.firstPage.key ?? "",
							result: answers.list,
						}),
					),
				]),
		...(answers.facets === undefined
			? []
			: [
					ex(
						LogsExplorer.Message.CompletedFetchFacets({
							key: explorer.facets.key ?? "",
							result: answers.facets,
						}),
					),
				]),
		...(answers.volume === undefined
			? []
			: [
					ex(
						LogsExplorer.Message.CompletedFetchVolume({
							key: explorer.volume.key ?? "",
							result: answers.volume,
						}),
					),
				]),
		ex(
			LogsExplorer.Message.CompletedFetchAttributeKeys({
				key: explorer.attributeKeys.key ?? "",
				result: Result.succeed(FIXTURE_ATTRIBUTE_KEYS),
			}),
		),
		...(answers.presence === undefined
			? []
			: [
					Message.CompletedLoadSignalPresence({
						result: Result.succeed({
							logs:
								answers.presence === "absent"
									? { status: "absent", lastSeenMs: null }
									: { status: "present", lastSeenMs: FIXTURE_NOW_MS - 3_600_000 },
						}),
					}),
				]),
	]
	return Arr.reduce(messages, model, step(context))
}

const LOADED: Answers = {
	list: Result.succeed({ logs: fixtureLogs(8), cursor: "cursor-1" }),
	facets: Result.succeed(FIXTURE_FACETS),
	volume: Result.succeed(FIXTURE_VOLUME),
	presence: "present",
}
const EMPTY: Answers = {
	list: Result.succeed({ logs: [], cursor: null }),
	facets: Result.succeed({ services: [], severities: [], deploymentEnvs: [], namespaces: [] }),
	volume: Result.succeed([]),
	presence: "present",
}

const FILTERED: Search = {
	severities: ["ERROR"],
	services: ["checkout"],
	excludedDeploymentEnvs: ["staging"],
	attrs: ["log:http.route=/api/checkout"],
	whereClause: 'severity = "ERROR" AND service.name = "checkout"',
	columns: ["http.route"],
	search: "declined",
}

const detailMessage = (message: LogDetail.Message) => ex(LogsExplorer.Message.GotDetailMessage({ message }))

/** The sheet open on the error log at tab `tab`, its panels answered. */
const sheetAt = (tab: number, search: Search = {}): Model => {
	const base = answered(windowed(search), {
		...LOADED,
		list: Result.succeed({ logs: [FIXTURE_ERROR_LOG, ...fixtureLogs(4, false)], cursor: null }),
	})
	const opened = step(CONTEXT)(
		base,
		ex(LogsExplorer.Message.GotStreamMessage({ message: LogsStream.Message.ClickedRow({ index: 0 }) })),
	)
	const tabbed =
		tab === 0
			? opened
			: step(CONTEXT)(
					opened,
					detailMessage(
						LogDetail.Message.GotTabsMessage({
							message: Tabs.Message.ClickedTab({ index: tab }),
						}),
					),
				)
	const detail = tabbed.explorer.detail
	const panelAnswers: ReadonlyArray<LogDetail.Message> = [
		...(detail.traceLogs.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceLogs({
						key: detail.traceLogs.key,
						result: Result.succeed(FIXTURE_TRACE_LOGS),
					}),
				]),
		...(detail.traceSpans.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceSpans({
						key: detail.traceSpans.key,
						result: Result.succeed(FIXTURE_TRACE_SPANS),
					}),
				]),
		...(detail.contextBefore.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: detail.contextBefore.key,
						side: "before",
						result: Result.succeed(fixtureLogs(3, false)),
					}),
				]),
		...(detail.contextAfter.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: detail.contextAfter.key,
						side: "after",
						result: Result.succeed([]),
					}),
				]),
	]
	const done = Arr.reduce(Arr.map(panelAnswers, detailMessage), tabbed, step(CONTEXT))
	const shown = done.explorer.detail
	return {
		...done,
		explorer: {
			...done.explorer,
			detail: {
				...shown,
				dialog: Dialog.init(shown.dialog.id, "sheet", { isOpen: true }),
				tabs: Tabs.init({ idBase: 900, values: shown.tabs.values, selected: shown.tabs.selected }),
			},
		},
	}
}

const views = viewsDriver((model: Model, message: SavedViews.Message) =>
	update(model, Message.GotSavedViewsMessage({ message }), CONTEXT),
)

const liveScrolledAway = (): Model => {
	const opened = sheetAt(0, { refresh: 30 })
	return { ...opened, explorer: { ...opened.explorer, isScrolledAway: true } }
}

// Highlighted JSON is drawn once the highlighter loaded; the sheet is drawn settled open.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("logs list baselines", () => {
	it("draws every state", async () => {
		const loaded = answered(windowed(), LOADED)
		const states: ReadonlyArray<readonly [string, Model, PageContext]> = [
			["loading", windowed(), CONTEXT],
			["never-received", answered(windowed(), { presence: "absent" }), CONTEXT],
			["loaded", loaded, CONTEXT],
			[
				"loaded-plotted",
				step(CONTEXT)(loaded, ex(LogsExplorer.Message.ResolvedThemeColors({ colors: {} }))),
				CONTEXT,
			],
			["filtered", answered(windowed(FILTERED), LOADED), CONTEXT],
			["empty", answered(windowed(), EMPTY), CONTEXT],
			[
				"empty-search",
				answered(windowed({ search: "nomatch", excludedSeverities: ["DEBUG"] }), EMPTY),
				CONTEXT,
			],
			[
				"empty-trace",
				answered(windowed({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }), EMPTY),
				CONTEXT,
			],
			[
				"failed",
				answered(windowed(), {
					list: Result.fail(FAILURE),
					facets: Result.fail(FAILURE),
					volume: Result.fail(FAILURE),
				}),
				CONTEXT,
			],
			["facets-failed", answered(windowed(), { ...LOADED, facets: Result.fail(FAILURE) }), CONTEXT],
			["pinned", answered(windowed({}, PINNED), LOADED, PINNED), PINNED],
			["custom-range", answered(windowed({ ...FIXTURE_WINDOW }), LOADED), CONTEXT],
			["live-paused", liveScrolledAway(), CONTEXT],
			["sheet-attributes", sheetAt(0), CONTEXT],
			["sheet-trace", sheetAt(1), CONTEXT],
			["sheet-context", sheetAt(2), CONTEXT],
			["sheet-raw", sheetAt(3), CONTEXT],
			["sheet-infrastructure", sheetAt(4), CONTEXT],
			[
				"advanced-open",
				Arr.reduce(
					[
						Message.ClickedAdvancedFilter(),
						Message.ChangedAdvancedDraft({
							value: 'severity = "ERROR" AND service.name = "checkout"',
						}),
					],
					answered(windowed({ whereClause: 'severity = "ERROR"' }), LOADED),
					step(CONTEXT),
				),
				CONTEXT,
			],
			[
				"saved-view",
				views.listed(answered(windowed({ severities: ["ERROR"], timePreset: "1h" }), LOADED), [
					savedView("logs", "0a", "Checkout errors", {
						search: { severities: ["ERROR"], timePreset: "1h" },
					}),
				]),
				CONTEXT,
			],
		]
		await Promise.all(
			Arr.map(states, async ([name, model, context]) =>
				expect(await html(model, context)).toMatchFileSnapshot(`__parity__/list-${name}.html`),
			),
		)
	})
})
