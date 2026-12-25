// The trace page's behaviour, ported from the Foldkit page's scene tests: the reads a trace asks
// for, the selection and the view written to the URL, Escape and the mobile span sheet. What
// Foldkit tested of its own request bookkeeping (superseded keys) is the query cache's now.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { SpanId, TraceId } from "@maple/domain"
import type { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { TrackResizeDrag } from "@maple/views/kit/Resizable"
import { SpanPanel, SpanPanelEvents } from "@maple/views/kit/traces/SpanPanel"
import { LOG_LIMIT } from "@maple/views/kit/traces/SpanQueries"
import { LogSheet, LogSheetEvents } from "@maple/views/logs/sheet/LogSheet"
import { componentHtml } from "@maple/views/testing/render"
import { shortId } from "@maple/ui/lib/ids"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../app-requests"
import { spanLogKey } from "../../data/trace-source"
import { ReadSpanLog } from "../../queries/traces"
import { AppRoute, urlToAppRoute } from "../../route"
import { fromString } from "../../route/url"

import {
	FIXTURE_COMMIT,
	FIXTURE_DB,
	FIXTURE_TRACE,
	FIXTURE_TRACE_DATA,
	traceFixtureLayer,
	traceFixtureProps,
} from "./fixtures"
import { snappedCorrelationWindow } from "./trace-route"
import { TracePageNoDeps, traceBreadcrumbs } from "./TracePage"
import {
	CopyTraceCommitSha,
	MeasureSplit,
	TraceViewComponent,
	TraceViewEvents,
	TraceViewMessage,
	type TraceViewProps,
} from "./TraceView"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof TraceViewComponent>

const PROPS: TraceViewProps = {
	traceId: FIXTURE_TRACE,
	t: "2026-10-01 11:43:32",
	view: "timeline",
	isPeek: false,
	dialogId: "trace-page",
	listQuery: "",
	orgId: "org_parity",
	timeZone: "UTC",
	isMobile: false,
}

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The trace entered; its clock and replay stay out. */
const entered = (props: Partial<TraceViewProps> = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(TraceViewComponent, { ...PROPS, ...props })
		s.keepPending("clock").keepPending("replay")
		return s
	})

/** The hierarchy answered: the correlation reads start under its window. */
const loaded = (s: Steps) =>
	s
		.keepPending("hierarchy")
		.loaded("hierarchy", FIXTURE_TRACE_DATA)
		.keepPending("logsCount")
		.keepPending("productEvents")
		.keepPending("spanEvents")

describe("trace commit", () => {
	it("a click copies the whole SHA", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = loaded(yield* entered())
					s.send(TraceViewMessage.ClickedCopyCommitSha({ sha: FIXTURE_COMMIT })).expectExact(
						CopyTraceCommitSha.make({ sha: FIXTURE_COMMIT }),
					)
					s.resolve(CopyTraceCommitSha, TraceViewMessage.CompletedCopyCommitSha({ isOk: true }))
					s.expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a SHA a repository can hold opens a card, and any other revision only copies", async () => {
		const revision = (value: string) => {
			const [root] = FIXTURE_TRACE_DATA.rootSpans
			return componentHtml(
				TracePageNoDeps,
				traceFixtureProps(),
				traceFixtureLayer({
					hierarchy: {
						ok: {
							...FIXTURE_TRACE_DATA,
							rootSpans:
								root === undefined
									? []
									: [{ ...root, resourceAttributes: { "vcs.ref.head.revision": value } }],
						},
					},
				}),
			)
		}
		const [commit, tag] = await Promise.all([revision(FIXTURE_COMMIT), revision("v2.4.1")])
		assert.include(commit, 'id="trace-commit-card-trigger"')
		assert.include(tag, "Copy commit SHA v2.4.1")
		assert.notInclude(tag, "trace-commit-card")
	})
})

describe("trace", () => {
	it("entry asks for the span hierarchy at the URL's time and the replays together", async () => {
		await story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.keepPending("hierarchy")
				assert.deepStrictEqual(argsOf(s, "hierarchy"), {
					orgId: "org_parity",
					traceId: FIXTURE_TRACE,
					timestamp: "2026-10-01 11:43:32",
				})
				// a session that saw the trace may have started a day before it
				assert.deepStrictEqual(argsOf(s, "replay"), {
					orgId: "org_parity",
					traceId: FIXTURE_TRACE,
					startTime: "2026-09-30 11:38:30",
					endTime: "2026-10-01 11:48:30",
				})
				assert.isUndefined(argsOf(s, "logsCount"))
			}),
		)

		// an id that is not a trace id asks for nothing
		await story(
			Effect.gen(function* () {
				const s = yield* Story.make(TraceViewComponent, { ...PROPS, traceId: "  " })
				s.keepPending("clock")
				assert.isUndefined(argsOf(s, "hierarchy"))
				assert.isUndefined(argsOf(s, "replay"))
			}),
		)

		// a trace that runs past the link's window asks again for replays up to its own end
		await story(
			Effect.gen(function* () {
				const replayEnd = (totalDurationMs: number) =>
					Effect.gen(function* () {
						const s = yield* entered()
						s.keepPending("hierarchy").loaded("hierarchy", {
							...FIXTURE_TRACE_DATA,
							totalDurationMs,
						})
						s.keepPending("logsCount").keepPending("productEvents").keepPending("spanEvents")
						if (totalDurationMs > 120) s.keepPending("replay")
						return argsOf(s, "replay")?.endTime
					})
				assert.strictEqual(yield* replayEnd(120), "2026-10-01 11:48:30")
				assert.strictEqual(yield* replayEnd(2 * 3_600_000), "2026-10-01 13:48:30")
			}),
		)

		// a loaded trace asks for its span events, its logs count and product events in its window
		await story(
			Effect.gen(function* () {
				const s = yield* entered()
				loaded(s)
				assert.deepInclude(argsOf(s, "spanEvents"), { traceId: FIXTURE_TRACE, totalDurationMs: 120 })
				const window = Option.getOrThrow(snappedCorrelationWindow("2026-10-01 11:43:32.411", 120))
				assert.deepStrictEqual(argsOf(s, "logsCount"), {
					orgId: "org_parity",
					traceId: FIXTURE_TRACE,
					...window,
				})
				// Five minutes either side of the trace, snapped.
				assert.strictEqual(Str.slice(0, 16)(window.startTime), "2026-10-01 11:38")
				assert.deepStrictEqual(argsOf(s, "productEvents"), argsOf(s, "logsCount"))
			}),
		)

		// Escape on the page closes the span panel; there is no Escape listener without a span
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId })
				loaded(s)
				assert.include(s.subscriptions, "trace-escape-closes-span:true")
				s.subscription(
					"trace-escape-closes-span:true",
					TraceViewMessage.PickedSpan({ spanId: null }),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: null }))
				s.props((props) => ({ ...props, spanId: undefined }))
				assert.notInclude(s.subscriptions, "trace-escape-closes-span:true")
			}),
		)

		// a span panel filter goes to a fresh traces list carrying only that attribute
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedAttributeFilter({
						scope: "resource",
						key: "service.namespace",
						value: "shop",
						isExclude: true,
					}),
				)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				const params = new URL(url, "https://app.test").searchParams
				assert.strictEqual(new URL(url, "https://app.test").pathname, "/traces")
				assert.deepStrictEqual(JSON.parse(params.get("resourceAttributeFilters") ?? "null"), [
					{ key: "service.namespace", value: "shop", negated: true },
				])
			}),
		)
	})

	it("a filter from the span panel keeps the list's window, and reads every span for a child span", async () => {
		const DAY_LATER = Date.UTC(2026, 9, 2, 12)
		const opened = (props: Partial<TraceViewProps>) =>
			Effect.gen(function* () {
				const s = yield* Story.make(TraceViewComponent, { ...PROPS, ...props })
				s.loaded("clock", DAY_LATER).keepPending("replay")
				loaded(s)
				s.send(
					TraceViewMessage.RequestedAttributeFilter({
						scope: "span",
						key: "db.system",
						value: "postgresql",
						isExclude: false,
					}),
				)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				return new URL(url, "https://app.test").searchParams
			})
		await story(
			Effect.gen(function* () {
				// Opened from a list: its window, not its filters.
				const kept = yield* opened({
					spanId: FIXTURE_DB.spanId,
					listQuery: "timePreset=7d&services=%5B%22shop%22%5D",
				})
				assert.strictEqual(kept.get("timePreset"), "7d")
				assert.isNull(kept.get("services"))
				assert.strictEqual(kept.get("rootOnly"), "false")
				// Opened by its link a day later: the day around the trace.
				const around = yield* opened({ spanId: FIXTURE_TRACE_DATA.rootSpans[0]?.spanId })
				assert.strictEqual(around.get("startTime"), "2026-09-30 23:43:32")
				assert.strictEqual(around.get("endTime"), "2026-10-01 23:43:32")
				assert.isNull(around.get("rootOnly"))
			}),
		)
	})

	it("a span link inside this trace selects its span; one to another trace opens it at that span", async () => {
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: "1a2b3c4d5e6f7081",
					}),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: "1a2b3c4d5e6f7081" }))
				const other = "4bf92f3577b34da6a3ce929d0e0e4736"
				s.send(TraceViewMessage.RequestedLinkedSpan({ traceId: other, spanId: "00f067aa0ba902b7" }))
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				const parsed = new URL(url, "https://app.test")
				assert.strictEqual(parsed.pathname, `/traces/${other}`)
				assert.strictEqual(parsed.searchParams.get("spanId"), "00f067aa0ba902b7")
				assert.strictEqual(parsed.searchParams.get("view"), "waterfall")
			}),
		)

		// a link to this trace selects its span when the route's id carries whitespace
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ traceId: ` ${FIXTURE_TRACE} `, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: FIXTURE_DB.spanId,
					}),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: FIXTURE_DB.spanId }))
				assert.isFalse(Arr.some(s.pending, (run) => run.command.name === Navigate.key))
			}),
		)

		// a link to a span of this trace that is not loaded keeps the selection and says so
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: "ffffffffffffffff",
					}),
				)
				assert.lengthOf(s.current.emitted, 0)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === ShowToast.key),
				)?.command.args
				s.resolve(ShowToast, Component.noop)
				assert.include(JSON.stringify(args), "That span is not loaded")
			}),
		)
	})

	it("clicking a log in the span panel opens the log sheet and handles sheet actions", async () => {
		const LOG: LogRecord = {
			timestamp: "2026-10-01 11:43:32.450",
			exactTimestamp: "2026-10-01 11:43:32.450000000",
			recordIdentity: "log-db-1",
			severityText: "ERROR",
			severityNumber: 17,
			serviceName: "checkout",
			body: "connection pool exhausted",
			traceId: Schema.decodeSync(TraceId)(FIXTURE_TRACE),
			spanId: Schema.decodeSync(SpanId)(FIXTURE_DB.spanId),
			logAttributes: { "db.system": "postgresql" },
			resourceAttributes: { "service.namespace": "shop" },
		}
		const SECOND_LOG: LogRecord = {
			...LOG,
			timestamp: "2026-10-01 11:43:32.460",
			exactTimestamp: "2026-10-01 11:43:32.460000000",
			recordIdentity: "log-db-2",
			body: "retrying pool acquire",
		}

		const LOG_KEY = spanLogKey(LOG)

		// spanLogKey stays stable when a newer same-millisecond log sorts ahead of the displayed row.
		const NEWER_SAME_MS: LogRecord = {
			...LOG,
			exactTimestamp: "2026-10-01 11:43:32.450999000",
			recordIdentity: "log-db-newer",
			body: "later event in same millisecond",
		}
		assert.notStrictEqual(spanLogKey(NEWER_SAME_MS), LOG_KEY)
		assert.strictEqual(
			Option.getOrUndefined(Arr.findFirst([NEWER_SAME_MS, LOG], (row) => spanLogKey(row) === LOG_KEY))
				?.body,
			"connection pool exhausted",
		)

		// Emitting RequestedLog from SpanPanel runs ReadSpanLog and renders the LogSheet with the log body.
		await story(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(TraceViewComponent, {
					...PROPS,
					spanId: FIXTURE_DB.spanId,
				})
				s.keepPending("clock")
					.keepPending("replay")
					.loaded("hierarchy", FIXTURE_TRACE_DATA)
					.keepPending("logsCount")
					.keepPending("productEvents")
					.keepPending("spanEvents")
					.expectMount(MeasureSplit())
					.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
					.childEmit(
						SpanPanel,
						`span-panel:${FIXTURE_DB.spanId}`,
						SpanPanelEvents.RequestedLog({ key: LOG_KEY }),
					)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === ReadSpanLog.key),
				)?.command.args
				assert.deepStrictEqual(args, {
					traceId: FIXTURE_TRACE,
					spanId: FIXTURE_DB.spanId,
					startTime: FIXTURE_DB.startTime,
					durationMs: FIXTURE_DB.durationMs,
					limit: LOG_LIMIT,
					key: LOG_KEY,
				})
				// Resolving ReadSpanLog mounts LogSheet with key "span-log-sheet" and wires its events.
				s.resolve(ReadSpanLog, LOG)
					.childEmit(
						LogSheet,
						"span-log-sheet",
						LogSheetEvents.Copied({ label: "Log JSON", isOk: true }),
					)
					.resolve(ShowToast, Component.noop)
					.childEmit(LogSheet, "span-log-sheet", LogSheetEvents.RequestedClose())
			}),
		)

		// Missing log increments refresh version; sheet navigation, copy toast, attribute filter, and close all work.
		await story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId })
				loaded(s)
				s.send(TraceViewMessage.RequestedLog({ key: "0:missing" })).resolve(ReadSpanLog, null)
				assert.strictEqual(s.model.spanLogsRefreshVersion, 1)
				assert.isFalse(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetLog, null)

				s.send(TraceViewMessage.RequestedLog({ key: "0:2026-10-01 11:43:32.450" })).resolve(
					ReadSpanLog,
					LOG,
				)
				assert.isTrue(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetSession, 1)
				assert.strictEqual(s.model.sheetSpanId, FIXTURE_DB.spanId)
				assert.strictEqual(s.model.sheetLog?.body, "connection pool exhausted")

				s.send(TraceViewMessage.SelectedLogSheetLog({ log: SECOND_LOG }))
				assert.strictEqual(s.model.sheetLog?.body, "retrying pool acquire")
				assert.strictEqual(s.model.sheetSession, 1)

				s.send(TraceViewMessage.CopiedInLogSheet({ label: "Log JSON", isOk: true }))
				s.resolve(ShowToast, Component.noop)

				s.send(
					TraceViewMessage.ChoseLogSheetAttributeFilter({
						source: "log",
						key: "db.system",
						value: "postgresql",
						negated: false,
					}),
				)
				const navArgs = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url =
					typeof navArgs === "object" && navArgs !== null && "url" in navArgs
						? String(navArgs.url)
						: ""
				const parsed = new URL(url, "https://app.test")
				assert.strictEqual(parsed.pathname, "/logs")
				assert.deepStrictEqual(JSON.parse(parsed.searchParams.get("attrs") ?? "null"), [
					"log:db.system=postgresql",
				])

				s.send(TraceViewMessage.RequestedCloseLogSheet())
				assert.isFalse(s.model.isSheetOpen)
			}),
		)
	})
})

it("trace page", async () => {
	{
		// the Traces crumb keeps the list filters; the trace crumb follows the read
		const loading = traceBreadcrumbs(FIXTURE_TRACE, "hasError=true", AsyncResult.initial())
		assert.deepStrictEqual(loading, [
			{ label: "Traces", href: "/traces?hasError=true" },
			{ label: "Loading…" },
		])
		assert.deepStrictEqual(traceBreadcrumbs("  ", "", AsyncResult.initial())[1], { label: "Not found" })
		assert.deepStrictEqual(
			traceBreadcrumbs(FIXTURE_TRACE, "", AsyncResult.success(FIXTURE_TRACE_DATA))[1],
			{
				label: shortId(FIXTURE_TRACE, "trace"),
			},
		)
	}
	{
		// a trace that is cut, or may be, says how many of its spans it shows, a whole one nothing
		const shown = (truncated: boolean, totalSpanCount: number | undefined) =>
			componentHtml(
				TracePageNoDeps,
				traceFixtureProps(),
				traceFixtureLayer({
					hierarchy: { ok: { ...FIXTURE_TRACE_DATA, truncated, totalSpanCount } },
				}),
			)
		const [olderApi, whole, counted, uncounted, unchecked] = await Promise.all([
			componentHtml(TracePageNoDeps, traceFixtureProps(), traceFixtureLayer()),
			shown(false, 4),
			shown(true, 12_431),
			shown(true, undefined),
			shown(false, undefined),
		])
		assert.notInclude(olderApi, "Showing")
		assert.notInclude(whole, "Showing")
		assert.include(unchecked, "Showing 4 spans, the trace may have more")
		assert.include(counted, "Showing 4 of 12,431 spans")
		assert.include(uncounted, "Showing 4 spans of a larger trace")
	}
	{
		// a URL naming a span the trace did not load says so, cut at the cap or not
		const at = (spanId: string | undefined, truncated: boolean) =>
			componentHtml(
				TracePageNoDeps,
				traceFixtureProps(spanId === undefined ? {} : { spanId }),
				traceFixtureLayer({ hierarchy: { ok: { ...FIXTURE_TRACE_DATA, truncated } } }),
			)
		const [none, loadedSpan, cut, absent] = await Promise.all([
			at(undefined, true),
			at(FIXTURE_DB.spanId, true),
			at("ffffffffffffffff", true),
			at("ffffffffffffffff", false),
		])
		assert.notInclude(none, "The linked span is not shown")
		assert.notInclude(loadedSpan, "The linked span is not shown")
		assert.include(cut, "It is not among the spans this view loaded for the trace.")
		assert.include(absent, "It is not among the spans this view loaded for the trace.")
	}
	{
		// "View session replay" deep-links with `at` set to the trace's start (never `t`)
		const sessionId = "a11ce5e55100c0ffee00000000000001"
		const html = await componentHtml(
			TracePageNoDeps,
			traceFixtureProps(),
			traceFixtureLayer({ replay: { ok: sessionId } }),
		)
		const match = /href="([^"]*\/replays\/[^"]*)"/.exec(html)
		const rawHref = match?.[1]
		assert.isDefined(rawHref)
		const href = Str.replaceAll("&amp;", "&")(rawHref)
		const url = new URL(href, "http://maple.test")
		assert.isFalse(url.searchParams.has("t"))
		const parsed = urlToAppRoute(Option.getOrThrow(fromString(url.href)))
		assert.deepStrictEqual(
			parsed,
			AppRoute.Replay({ sessionId, search: { at: FIXTURE_TRACE_DATA.traceStartTime } }),
		)
	}
})
