// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/query` in Maple Local: a read-only SQL console over the local chDB tables. Its Model,
 * messages and reads are in `def.ts`, the sidebar and result parts in `view-parts.ts`.
 */
import { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Kbd } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { formatElapsed } from "../../lib/query-console"
import { PageShell } from "../../kit/PageShell"
import { EmptyNotice } from "../../kit/Placeholders"
import { Toolbar, ToolbarStat, ToolbarStats } from "../../kit/Toolbar"
import { localRequestsLayer } from "../../requests"
import type { NativePageProps } from "../../context"
import {
	DownloadRows,
	initialLocalQueryModel,
	LocalQueryDef,
	type LocalQueryModel,
	LocalQueryMessage,
	localQueryDataLayers,
	type QueryRunResult,
	sqlHash,
	sqlOf,
} from "./def"
import { QueryError, QueryResultTable, QuerySidebar } from "./view-parts"
import { replaceHash as replace } from "../page-helpers"

type Queries = Parameters<Parameters<typeof LocalQueryDef.view>[0]>[0]["queries"]
type H = Html.H<LocalQueryMessage>
type Run = Queries["run"]

const succeeded = (run: Run): QueryRunResult | null =>
	AsyncResult.isSuccess(run) && !run.waiting ? run.value : null

const ConsoleToolbar = (h: H, run: Run) => {
	const answer = succeeded(run)
	const rows = answer?.rows ?? []
	const download = (format: "Csv" | "Json", label: string) =>
		Button(h, { variant: "outline", size: "sm", isDisabled: rows.length === 0 }, [label]).on(
			"click",
			LocalQueryMessage.ClickedDownload({ format }),
		)
	return Toolbar(h).children(
		HStack(h, { gap: "4", className: "flex-wrap" }).children(
			answer !== null
				? [
						ToolbarStat(h, { value: rows.length, label: rows.length === 1 ? "row" : "rows" }),
						Typography(h, { size: "sm", tone: "muted", className: "whitespace-nowrap" }).children(
							Typography(h, { weight: "medium", tone: "foreground", numeric: true }).children(
								formatElapsed(answer.elapsedMs),
							),
							" ",
							"elapsed",
						),
					]
				: [
						Typography(h, { size: "sm", tone: "muted" }).children(
							"Read-only SQL against the local chDB tables",
						),
					],
		),
		ToolbarStats(h, "shrink-0 gap-2").children(download("Csv", "CSV"), download("Json", "JSON")),
	)
}

const isRunning = (model: LocalQueryModel, run: Run): boolean => model.run !== null && run.waiting

const Editor = (h: H, model: LocalQueryModel, run: Run, sql: string, isMac: boolean) =>
	h.div.class("space-y-2 border-b p-4").children(
		Textarea(h, {
			id: "query-console-sql",
			controlClassName: "max-h-72 min-h-28 font-mono text-base sm:text-xs leading-relaxed",
		})
			.attrs({
				"aria-label": "SQL query",
				placeholder: "SELECT * FROM traces WHERE OrgId = 'local' LIMIT 100",
				spellcheck: "false",
			})
			.value(sql)
			.on("input", ({ value }) => LocalQueryMessage.ChangedSql({ text: value }))
			.on(
				"keydown",
				({ key, meta, ctrl }) =>
					key === "Enter" && (meta || ctrl) ? LocalQueryMessage.ClickedRun() : undefined,
				{ preventDefault: true },
			),
		HStack(h, { gap: "2", justify: "between" }).children(
			HStack(h, {
				as: "span",
				gap: "1",
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				Kbd(h).children(isMac ? "⌘" : "Ctrl"),
				Kbd(h).children("Enter"),
				h.span.class("ml-1").children("to run"),
			),
			isRunning(model, run)
				? Button(h, { variant: "outline", size: "sm", className: "gap-1.5" }, [
						Spinner(h, "size-3.5"),
						"Cancel",
					]).on("click", LocalQueryMessage.ClickedCancel())
				: Button(h, { size: "sm", isDisabled: Str.trim(sql) === "" }, ["Run"]).on(
						"click",
						LocalQueryMessage.ClickedRun(),
					),
		),
	)

const Result = (h: H, model: LocalQueryModel, run: Run) => {
	if (model.run === null)
		return EmptyNotice(h, {
			icon: Icon(h, "CodeIcon"),
			title: "Run a query",
			hint: "Pick a table or an example from the sidebar, or write your own SELECT. Every table is scoped by OrgId = 'local'.",
		})
	if (run.waiting || AsyncResult.isInitial(run))
		return HStack(h, { align: "center", justify: "center", className: "h-24" }).children(
			Spinner(h, "size-4"),
		)
	if (AsyncResult.isFailure(run))
		return Option.match(AsyncResult.error(run), {
			onNone: () => QueryError(h, "Query failed", "The request stopped before the server answered."),
			onSome: (failure) => QueryError(h, failure.title, failure.detail),
		})
	return run.value.rows.length === 0
		? EmptyNotice(h, { title: "No rows", hint: "The query ran and returned an empty result." })
		: QueryResultTable(h, run.value.rows)
}

export const LocalQueryView = (h: H, model: LocalQueryModel, props: NativePageProps, queries: Queries) => {
	const sql = sqlOf(props)
	const isMac = AsyncResult.isSuccess(queries.isMac) && queries.isMac.value
	return PageShell(
		h,
		{
			sidebar: QuerySidebar(h, queries.tables),
			toolbar: ConsoleToolbar(h, queries.run),
			isFilterDrawerOpen: model.isFilterDrawerOpen,
			onOpenFilters: LocalQueryMessage.ClickedOpenFilters(),
			onCloseFilters: LocalQueryMessage.ClosedFilters(),
		},
		VStack(h, { className: "h-full min-h-0" }).children(
			Editor(h, model, queries.run, sql, isMac),
			ScrollRegion(h, { className: "overflow-auto" }).children(Result(h, model, queries.run)),
		),
	)
}

export const LocalQueryPageNoDeps = LocalQueryDef.make({
	init: () => initialLocalQueryModel,
	update: {
		ChangedSql: ($, { text }) => $.run(replace(sqlHash($.props, text))),
		ClickedPickSql: ($, { sql }) => $.run(replace(sqlHash($.props, sql))),
		ClickedRun: ($) => {
			const sql = Str.trim(sqlOf($.props))
			if (sql === "") return $.model
			const id = $.model.nextRunId
			return $.evolve({ run: { id, sql }, nextRunId: Num.increment(id) })
		},
		// The console goes idle; dropping the run's args stops its request.
		ClickedCancel: ($) =>
			$.model.run !== null && $.queries.run.waiting ? $.evolve({ run: null }) : $.model,
		ClickedDownload: ($, { format }) => {
			const rows = succeeded($.queries.run)?.rows ?? []
			return rows.length === 0 ? $.model : $.run(DownloadRows.make({ format, rows }))
		},
		ClickedOpenFilters: ($) => $.evolve({ isFilterDrawerOpen: true }),
		ClosedFilters: ($) => $.evolve({ isFilterDrawerOpen: false }),
	},
	view: (h, model) => LocalQueryView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a run on screen), its reads live: tests and parity. */
export const localQueryProbe = (model: LocalQueryModel) =>
	LocalQueryDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => LocalQueryView(h, current, h.props, h.queries),
	})

export const LocalQueryPage = LocalQueryPageNoDeps.pipe(
	Component.provide([...localQueryDataLayers, ...localRequestsLayer]),
)
