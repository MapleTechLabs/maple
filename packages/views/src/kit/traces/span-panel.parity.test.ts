// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Effect, Layer, Option, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { FIXTURE_START, spanIdOf, spanNode } from "../../fixtures/trace-fixture"
import { type LoadFailure, toLoadFailure } from "../../data/load-failure"
import { componentHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { Message } from "../../traces/span-panel/message"
import { detailKeyOf, init, logsKeyOf, profileKeyOf, update } from "../../traces/span-panel/update"
import { view } from "../../traces/span-panel/view"
import type { SpanNodeData } from "../../traces/trace-data"
import { type LogEntry, type SpanDetail, type SpanProfile, TraceSource } from "../../traces/trace-source"
import { SpanPanel, type SpanPanelProps } from "./SpanPanel"
import { SpanQueriesLayer } from "./SpanQueries"

const FAILURE: LoadFailure = { ...toLoadFailure("boom"), message: "No such span" }

const DETAIL: SpanDetail = {
	spanAttributes: {
		"http.request.method": "GET",
		"http.route": "/orders",
		"http.response.status_code": "500",
	},
	resourceAttributes: { "service.name": "api", "cloud.platform": "cloudflare.workers" },
	events: [
		{
			name: "exception",
			timestamp: FIXTURE_START,
			offsetMs: 3,
			attributes: { "exception.type": "Error", "exception.message": "boom" },
		},
	],
}
const LOGS: ReadonlyArray<LogEntry> = [
	{ key: "l1", timestamp: FIXTURE_START, severityText: "ERROR", body: "failed to load order" },
	{ key: "l2", timestamp: FIXTURE_START, severityText: "INFO", body: "request started" },
]
const PROFILE: SpanProfile = {
	sampleType: "cpu",
	sampleUnit: "nanoseconds",
	totalValue: 50_000_000,
	stacks: [{ frames: ["main", "work"], files: ["/a.ts", "/a.ts"], lines: [1, 2], value: 50_000_000 }],
}

type Answers = Readonly<{
	detail: Result.Result<SpanDetail, LoadFailure>
	logs: Result.Result<ReadonlyArray<LogEntry>, LoadFailure>
	profile: SpanProfile | null
}>

/** A source answering each read from `answers`. */
const sourceOf = (answers: Answers) =>
	Layer.succeed(TraceSource, {
		spanDetail: () => Effect.asSome(Effect.fromResult(answers.detail)),
		spanLogs: () => Effect.fromResult(answers.logs),
		spanProfile: () => Effect.succeed(Option.fromNullOr(answers.profile)),
	})

const SPAN: SpanNodeData = spanNode("api", 1, [spanNode("child", 2)], {
	spanName: "GET /orders",
	serviceName: "api",
	statusCode: "Error",
	statusMessage: "Error: failed to load order\n    at load (orders.ts:12)",
	spanAttributes: { "http.request.method": "GET", "cache.system": "redis", "cache.result": "miss" },
	parentSpanId: spanIdOf("root"),
	durationMs: 40,
})

const foldkitModel = (span: SpanNodeData, answers: Answers) => {
	const start = init({ span, traceStartTime: FIXTURE_START, totalDurationMs: 120 }).model
	const messages = [
		Message.CompletedFetchDetail({ key: detailKeyOf(span), result: answers.detail }),
		Message.CompletedFetchLogs({ key: logsKeyOf(span), result: answers.logs }),
		Message.CompletedFetchProfile({ key: profileKeyOf(span), result: Result.succeed(answers.profile) }),
	]
	return Arr.reduce(messages, start, (model, message) => update(model, message).model)
}

describe("span panel parity", () => {
	const cases: ReadonlyArray<readonly [string, SpanNodeData, Answers, boolean]> = [
		[
			"a failed HTTP span with its detail, events, logs and a profile",
			SPAN,
			{ detail: Result.succeed(DETAIL), logs: Result.succeed(LOGS), profile: PROFILE },
			true,
		],
		[
			"a span whose detail read failed, with no logs and no samples",
			{ ...SPAN, statusCode: "Ok", statusMessage: "", spanAttributes: {} },
			{ detail: Result.fail(FAILURE), logs: Result.succeed([]), profile: null },
			false,
		],
		[
			"a span missing from the trace",
			{ ...SPAN, isMissing: true, statusCode: "", statusMessage: "" },
			{ detail: Result.succeed(DETAIL), logs: Result.fail(FAILURE), profile: null },
			false,
		],
	]
	for (const [name, span, answers, canFilterAttributes] of cases) {
		it(name, async () => {
			const want = await foldkitHtml((h) =>
				view(
					foldkitModel(span, answers),
					{ timeZone: "UTC", canFilterAttributes, logsDocsHref: "https://maple.dev/docs/logs" },
					h as HtmlBuilder<Message>,
				),
			)
			const props: SpanPanelProps = {
				span,
				traceStartTime: FIXTURE_START,
				totalDurationMs: 120,
				timeZone: "UTC",
				canFilterAttributes,
				logsDocsHref: "https://maple.dev/docs/logs",
				hasInfrastructureTab: false,
			}
			const got = await componentHtml(
				SpanPanel,
				props,
				SpanQueriesLayer.pipe(Layer.provide(sourceOf(answers))),
			)
			expect(firstDifference(want, got)).toBeNull()
		})
	}
})
