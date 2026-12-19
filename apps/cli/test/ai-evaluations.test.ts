// `gen_ai.evaluation.result` reaches `ai_evaluations` on a real ClickHouse engine, from both
// encodings: an OTLP log record (event name in `LogAttributes['event.name']`, the evaluated span in
// its context) and a span event on the evaluated span. A view that never fires reads as "no scores"
// forever, so this proves rows, not SQL text.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import * as Integrations from "@maple/query-engine-integrations"
import { CH as Compile, formatWarehouseDateTime } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { OrgId } from "@maple/domain"
import { DateTime, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_ai_evaluations"
/** Recent, so the 30- and 90-day TTLs keep every seed. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 - 3_600_000
const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"

const ts = (ms: number) =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
		", ",
	)})`

const list = <A>(items: ReadonlyArray<A>, render: (item: A) => string) =>
	`[${Arr.join(Arr.map(items, render), ", ")}]`

const insertLog = (
	db: Chdb,
	attributes: Readonly<Record<string, string>>,
	traceId = TRACE,
	spanId = SPAN,
	atMs = AT_MS,
) =>
	db.exec(
		`INSERT INTO logs (OrgId, Timestamp, TimestampTime, TraceId, SpanId, ServiceName, Body, LogAttributes, ResourceAttributes) VALUES ('${ORG}', '${ts(atMs)}', '${ts(atMs)}', '${traceId}', '${spanId}', 'evaluator', '', ${map(attributes)}, ${map({ "deployment.environment.name": "production" })})`,
	)

const insertSpan = (db: Chdb, events: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>) =>
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ServiceName, SpanName, EventsTimestamp, EventsName, EventsAttributes) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', 'c1c1c1c1c1c1c1c1', 'agent', 'chat claude', ${list(events, () => `'${ts(AT_MS + 1000)}'`)}, ${list(events, ([name]) => `'${name}'`)}, ${list(events, ([, attrs]) => map(attrs))})`,
	)

const Row = Schema.Struct({
	TraceId: Schema.String,
	SpanId: Schema.String,
	Name: Schema.String,
	ScoreValue: CH.CHNumber,
	HasScore: CH.CHNumber,
	ScoreLabel: Schema.String,
	Verdict: Schema.String,
	Explanation: Schema.String,
	Scope: Schema.String,
	Source: Schema.String,
	AnnotatorKind: Schema.String,
	ServiceName: Schema.String,
	DeploymentEnv: Schema.String,
})

const rows = (db: Chdb) =>
	decodeJsonEachRow(Row)(
		db.query(
			`SELECT TraceId, SpanId, Name, ScoreValue, HasScore, ScoreLabel, Verdict, Explanation, Scope, Source, AnnotatorKind, ServiceName, DeploymentEnv FROM ai_evaluations WHERE OrgId = '${ORG}' ORDER BY Name`,
		),
	)

describeWithChdb("ai_evaluations views", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-ai-evaluations-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("projects evaluation log records and span events, and nothing else", () => {
		insertLog(db, {
			"event.name": "gen_ai.evaluation.result",
			"gen_ai.evaluation.name": "Relevance",
			"gen_ai.evaluation.score.value": "0.82",
			"gen_ai.evaluation.explanation": "Answers the question",
			"maple_ai.evaluation.annotator_kind": "llm",
		})
		insertLog(db, {
			"event.name": "gen_ai.evaluation.result",
			"gen_ai.evaluation.name": "Task completion",
			"gen_ai.evaluation.score.label": "FAIL",
			"maple_ai.evaluation.scope": "Session",
			"maple_ai.evaluation.source": "maple_check",
			"maple_ai.evaluation.target.trace_id": "11111111111111111111111111111111",
		})
		// A target trace with no target span grades the trace; an uppercase id is stored as span rows store it.
		insertLog(db, {
			"event.name": "gen_ai.evaluation.result",
			"gen_ai.evaluation.name": "Answer quality",
			"gen_ai.evaluation.score.label": " PASS ",
			"maple_ai.evaluation.target.trace_id": "4BF92F3577B34DA6A3CE929D0E0E4736",
		})
		// A non-finite value is no score: it would poison every mean.
		insertLog(db, {
			"event.name": "gen_ai.evaluation.result",
			"gen_ai.evaluation.name": "Toxicity",
			"gen_ai.evaluation.score.value": "nan",
			// A categorical label with an explicit verdict: the verdict wins.
			"gen_ai.evaluation.score.label": "toxic",
			"maple_ai.evaluation.verdict": "Fail",
		})
		// Another event and a plain log: neither is a score.
		insertLog(db, { "event.name": "gen_ai.client.inference.operation.details" })
		insertLog(db, { "gen_ai.evaluation.name": "Not an event" })
		insertSpan(db, [
			["exception", { "exception.message": "boom" }],
			[
				"gen_ai.evaluation.result",
				{ "gen_ai.evaluation.name": "Groundedness", "gen_ai.evaluation.score.label": "pass" },
			],
		])

		expect(rows(db)).toEqual([
			{
				TraceId: "4bf92f3577b34da6a3ce929d0e0e4736",
				SpanId: "",
				Name: "Answer quality",
				ScoreValue: 0,
				HasScore: 0,
				ScoreLabel: " PASS ",
				Verdict: "pass",
				Explanation: "",
				Scope: "trace",
				Source: "otel",
				AnnotatorKind: "",
				ServiceName: "evaluator",
				DeploymentEnv: "production",
			},
			{
				TraceId: TRACE,
				SpanId: "c1c1c1c1c1c1c1c1",
				Name: "Groundedness",
				ScoreValue: 0,
				HasScore: 0,
				ScoreLabel: "pass",
				Verdict: "pass",
				Explanation: "",
				Scope: "span",
				Source: "otel",
				AnnotatorKind: "",
				ServiceName: "agent",
				DeploymentEnv: "",
			},
			{
				TraceId: TRACE,
				SpanId: SPAN,
				Name: "Relevance",
				ScoreValue: 0.82,
				HasScore: 1,
				ScoreLabel: "",
				Verdict: "",
				Explanation: "Answers the question",
				Scope: "span",
				Source: "otel",
				AnnotatorKind: "llm",
				ServiceName: "evaluator",
				DeploymentEnv: "production",
			},
			{
				// The target replaces the context as a pair: no span from the record's own trace.
				TraceId: "11111111111111111111111111111111",
				SpanId: "",
				Name: "Task completion",
				ScoreValue: 0,
				HasScore: 0,
				ScoreLabel: "FAIL",
				Verdict: "fail",
				Explanation: "",
				Scope: "session",
				Source: "maple_check",
				AnnotatorKind: "",
				ServiceName: "evaluator",
				DeploymentEnv: "production",
			},
			{
				TraceId: TRACE,
				SpanId: SPAN,
				Name: "Toxicity",
				ScoreValue: 0,
				HasScore: 0,
				ScoreLabel: "toxic",
				Verdict: "fail",
				Explanation: "",
				Scope: "span",
				Source: "otel",
				AnnotatorKind: "",
				ServiceName: "evaluator",
				DeploymentEnv: "production",
			},
		])
	})

	test("reads a verdict from a boolean value", () => {
		const scored = (name: string, value: string, type = "") =>
			insertLog(db, {
				"event.name": "gen_ai.evaluation.result",
				"gen_ai.evaluation.name": name,
				"gen_ai.evaluation.score.value": value,
				"maple_ai.evaluation.score.type": type,
			})
		scored("Bool true", "true")
		scored("Bool false", " False ")
		scored("Typed one", "1", "Boolean")
		scored("Typed zero", "0.0", "boolean")
		scored("Typed one, long", "1.00", "boolean")
		// An untyped 0 / 1 may be a 0..1 score: no verdict.
		scored("Untyped one", "1")
		const verdicts = Rec.fromEntries(
			Arr.map(rows(db), (row): [string, string] => [row.Name, row.Verdict]),
		)
		expect({
			"Bool true": verdicts["Bool true"],
			"Bool false": verdicts["Bool false"],
			"Typed one": verdicts["Typed one"],
			"Typed zero": verdicts["Typed zero"],
			"Typed one, long": verdicts["Typed one, long"],
			"Untyped one": verdicts["Untyped one"],
		}).toEqual({
			"Bool true": "pass",
			"Bool false": "fail",
			"Typed one": "pass",
			"Typed zero": "fail",
			"Typed one, long": "pass",
			"Untyped one": "",
		})
	})
})

describeWithChdb("ai_evaluations re-scores and response-only scores", () => {
	let root = ""
	let db: Chdb
	const params = {
		orgId: Schema.decodeSync(OrgId)(ORG),
		startTime: formatWarehouseDateTime(AT_MS - 3_600_000),
		endTime: formatWarehouseDateTime(AT_MS + 3_600_000),
	}
	const run = <A>(compiled: { readonly sql: string }, schema: Schema.Codec<A, unknown>) =>
		decodeJsonEachRow(schema)(db.query(normalizeSqlForClickHouseClient(compiled.sql)))
	const score = (
		extra: Readonly<Record<string, string>>,
		opts: { readonly atMs?: number; readonly traceId?: string; readonly spanId?: string } = {},
	) =>
		insertLog(
			db,
			{ "event.name": "gen_ai.evaluation.result", "gen_ai.evaluation.name": "Correctness", ...extra },
			opts.traceId ?? TRACE,
			opts.spanId ?? SPAN,
			opts.atMs ?? AT_MS,
		)
	const Summary = Schema.Struct({
		name: Schema.String,
		scoreCount: CH.CHNumber,
		passCount: CH.CHNumber,
		failCount: CH.CHNumber,
	})
	const Score = Schema.Struct({
		verdict: Schema.String,
		traceId: Schema.String,
		responseId: Schema.String,
	})

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-ai-evaluations-rescores-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// A judge re-scores one span under one identifier: the later verdict replaces the first.
		score(
			{ "gen_ai.evaluation.score.label": "fail", "maple_ai.evaluation.identifier": "run-1" },
			{ atMs: AT_MS - 60_000 },
		)
		score({ "gen_ai.evaluation.score.label": "pass", "maple_ai.evaluation.identifier": "run-1" })
		// An OTLP retry of an unkeyed score is one score; a different score at the same instant is not.
		score({ "gen_ai.evaluation.score.label": "fail" }, { spanId: "d2d2d2d2d2d2d2d2" })
		score({ "gen_ai.evaluation.score.label": "fail" }, { spanId: "d2d2d2d2d2d2d2d2" })
		score({ "gen_ai.evaluation.score.label": "pass" }, { spanId: "d2d2d2d2d2d2d2d2" })
		// A score written with no trace context, naming only the provider's response.
		score(
			{ "gen_ai.evaluation.score.label": "pass", "gen_ai.response.id": "resp_42" },
			{ traceId: "", spanId: "" },
		)
		db.exec(
			`INSERT INTO ai_trace_index (OrgId, Timestamp, TraceId, SpanId, ResponseId) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', 'e3e3e3e3e3e3e3e3', 'resp_42'), ('${ORG}', '${ts(AT_MS)}', '${TRACE}', 'f4f4f4f4f4f4f4f4', '')`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("counts a re-scored target and a resent score once, with the latest verdict", () => {
		expect(run(Compile.compileUnsafe(CH.aiEvaluationsSummaryQuery(), params), Summary)).toEqual([
			{ name: "Correctness", scoreCount: 4, passCount: 3, failCount: 1 },
		])
		const failures = run(
			Compile.compileUnsafe(CH.aiEvaluationScoresQuery({ verdict: "fail" }), params),
			Score,
		)
		// The replaced `fail` of run-1 is not a failure any more.
		expect(failures).toEqual([{ verdict: "fail", traceId: TRACE, responseId: "" }])

		// a later span event re-scoring the same span wins, by the event's own time
		const correctness = (verdict: string) => ({
			"gen_ai.evaluation.name": "Span judge",
			"gen_ai.evaluation.score.label": verdict,
			"maple_ai.evaluation.identifier": "judge-2",
		})
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ServiceName, SpanName, EventsTimestamp, EventsName, EventsAttributes) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', 'a9a9a9a9a9a9a9a9', 'agent', 'chat', ['${ts(AT_MS + 60_000)}', '${ts(AT_MS + 120_000)}'], ['gen_ai.evaluation.result', 'gen_ai.evaluation.result'], [${map(correctness("fail"))}, ${map(correctness("pass"))}])`,
		)
		expect(
			run(Compile.compileUnsafe(CH.aiEvaluationsSummaryQuery({ name: "Span judge" }), params), Summary),
		).toEqual([{ name: "Span judge", scoreCount: 1, passCount: 1, failCount: 0 }])

		// a keyed session score re-graded from another trace replaces the first
		const graded = (verdict: string, traceId: string, atMs: number) =>
			score(
				{
					"gen_ai.evaluation.name": "Session judge",
					"gen_ai.evaluation.score.label": verdict,
					"maple_ai.evaluation.scope": "session",
					"maple_ai.evaluation.session.id": "session-7",
					"maple_ai.evaluation.identifier": "judge-3",
				},
				{ traceId, atMs },
			)
		graded("fail", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", AT_MS - 60_000)
		graded("pass", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", AT_MS)
		expect(
			run(Compile.compileUnsafe(CH.aiEvaluationScoresQuery({ sessionId: "session-7" }), params), Score),
		).toEqual([{ verdict: "pass", traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", responseId: "" }])

		// finds response-only scores by response, and the span each response came from
		expect(
			run(
				Compile.compileUnsafe(CH.aiEvaluationScoresQuery({ responseIds: ["resp_42"] }), params),
				Score,
			),
		).toEqual([{ verdict: "pass", traceId: "", responseId: "resp_42" }])
		const spans = Schema.Struct({
			responseId: Schema.String,
			traceId: Schema.String,
			spanId: Schema.String,
		})
		const expected = [{ responseId: "resp_42", traceId: TRACE, spanId: "e3e3e3e3e3e3e3e3" }]
		expect(
			run(
				Compile.compileUnsafe(Integrations.aiResponseSpansQuery({ traceIds: [TRACE] }), params),
				spans,
			),
		).toEqual(expected)
		expect(
			run(
				Compile.compileUnsafe(
					Integrations.aiResponseSpansQuery({ responseIds: ["resp_42"] }),
					params,
				),
				spans,
			),
		).toEqual(expected)
	})
})

describeWithChdb("ai_evaluations reads", () => {
	let root = ""
	let db: Chdb
	const params = {
		orgId: Schema.decodeSync(OrgId)(ORG),
		startTime: formatWarehouseDateTime(AT_MS - 3_600_000),
		endTime: formatWarehouseDateTime(AT_MS + 3_600_000),
	}
	const run = <A>(compiled: { readonly sql: string }, schema: Schema.Codec<A, unknown>) =>
		decodeJsonEachRow(schema)(db.query(normalizeSqlForClickHouseClient(compiled.sql)))

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-ai-evaluations-reads-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const score = (name: string, extra: Readonly<Record<string, string>>, traceId = TRACE) =>
			insertLog(
				db,
				{ "event.name": "gen_ai.evaluation.result", "gen_ai.evaluation.name": name, ...extra },
				traceId,
			)
		score("Relevance", { "gen_ai.evaluation.score.value": "0.5" })
		score("Relevance", { "gen_ai.evaluation.score.value": "1" })
		score("Task completion", { "gen_ai.evaluation.score.label": "pass" })
		score(
			"Task completion",
			{ "gen_ai.evaluation.score.label": "fail", "gen_ai.evaluation.explanation": "gave up" },
			"22222222222222222222222222222222",
		)
		score(
			"Task completion",
			{ "gen_ai.evaluation.score.label": "fail", "error.type": "timeout" },
			"33333333333333333333333333333333",
		)
		// Offline session scores naming session-9: one emitted on a trace of another session, one on no trace.
		const named = {
			"maple_ai.evaluation.scope": "session",
			"maple_ai.evaluation.session.id": "session-9",
		}
		score("Session quality", named)
		score("Session quality", named, "")
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("summarizes each evaluator: verdicts, a mean only over numeric scores, evaluation failures", () => {
		{
			const rows = run(
				Compile.compileUnsafe(CH.aiEvaluationsSummaryQuery(), params),
				Schema.Struct({
					name: Schema.String,
					scoreCount: CH.CHNumber,
					passCount: CH.CHNumber,
					failCount: CH.CHNumber,
					valueCount: CH.CHNumber,
					avgValue: CH.CHNumber,
					errorCount: CH.CHNumber,
					traceCount: CH.CHNumber,
				}),
			)
			expect(rows).toEqual([
				{
					name: "Task completion",
					scoreCount: 3,
					passCount: 1,
					failCount: 2,
					valueCount: 0,
					avgValue: 0,
					errorCount: 1,
					traceCount: 3,
				},
				{
					name: "Relevance",
					scoreCount: 2,
					passCount: 0,
					failCount: 0,
					valueCount: 2,
					avgValue: 0.75,
					errorCount: 0,
					traceCount: 1,
				},
				// The score on no trace counts no trace.
				{
					name: "Session quality",
					scoreCount: 2,
					passCount: 0,
					failCount: 0,
					valueCount: 0,
					avgValue: 0,
					errorCount: 0,
					traceCount: 1,
				},
			])
		}
		{
			// buckets one evaluator's measures by the requested width
			const series = (bucketSeconds: number) =>
				run(
					Compile.compileUnsafe(CH.aiEvaluationTimeseriesQuery(), {
						...params,
						name: "Task completion",
						bucketSeconds,
					}),
					Schema.Struct({
						bucket: Schema.String,
						scoreCount: CH.CHNumber,
						passCount: CH.CHNumber,
						failCount: CH.CHNumber,
					}),
				)
			// Every seed shares one instant: one bucket, starting on the width's boundary.
			const hourly = series(3600)
			expect(
				Arr.map(hourly, ({ scoreCount, passCount, failCount }) => ({
					scoreCount,
					passCount,
					failCount,
				})),
			).toEqual([{ scoreCount: 3, passCount: 1, failCount: 2 }])
			expect(
				Str.startsWith(formatWarehouseDateTime(Math.floor(AT_MS / 3_600_000) * 3_600_000))(
					hourly[0]?.bucket ?? "",
				),
			).toBe(true)
			const daily = series(86_400)
			expect(
				Str.startsWith(formatWarehouseDateTime(Math.floor(AT_MS / 86_400_000) * 86_400_000))(
					daily[0]?.bucket ?? "",
				),
			).toBe(true)
		}
		{
			// splits one evaluator's measures by the service and environment that sent them
			const rows = run(
				Compile.compileUnsafe(CH.aiEvaluationBreakdownQuery(), {
					...params,
					name: "Task completion",
				}),
				Schema.Struct({
					serviceName: Schema.String,
					deploymentEnv: Schema.String,
					scoreCount: CH.CHNumber,
					failCount: CH.CHNumber,
				}),
			)
			expect(rows).toEqual([
				{ serviceName: "evaluator", deploymentEnv: "production", scoreCount: 3, failCount: 2 },
			])
		}
	})

	test("lists the scores grading a session's traces, newest first", () => {
		{
			const rows = run(
				Compile.compileUnsafe(
					CH.aiEvaluationScoresQuery({
						traceIds: [TRACE, "22222222222222222222222222222222"],
						excludeNamedSessions: true,
					}),
					params,
				),
				Schema.Struct({
					name: Schema.String,
					verdict: Schema.String,
					traceId: Schema.String,
					explanation: Schema.String,
				}),
			)
			// Every seed shares one instant, so only membership is defined here.
			expect(rows).toContainEqual({
				name: "Task completion",
				verdict: "fail",
				traceId: "22222222222222222222222222222222",
				explanation: "gave up",
			})
			// The session-9 score on TRACE is not this session's: the session-id read owns it.
			expect(rows.length).toBe(4)
			expect(Arr.some(rows, (row) => row.name === "Session quality")).toBe(false)
		}
		{
			// lists an evaluator's scores newest first
			const scored = (label: string, atMs: number) =>
				insertLog(
					db,
					{
						"event.name": "gen_ai.evaluation.result",
						"gen_ai.evaluation.name": "Recency",
						"gen_ai.evaluation.score.label": label,
					},
					TRACE,
					SPAN,
					atMs,
				)
			scored("oldest", AT_MS - 120_000)
			scored("newest", AT_MS)
			scored("middle", AT_MS - 60_000)
			const rows = run(
				Compile.compileUnsafe(CH.aiEvaluationScoresQuery({ name: "Recency" }), params),
				Schema.Struct({ scoreLabel: Schema.String }),
			)
			expect(Arr.map(rows, (row) => row.scoreLabel)).toEqual(["newest", "middle", "oldest"])
		}
		{
			// lists the session-scope scores naming a session, with or without a trace
			const rows = run(
				Compile.compileUnsafe(CH.aiEvaluationScoresQuery({ sessionId: "session-9" }), params),
				Schema.Struct({ name: Schema.String, traceId: Schema.String }),
			)
			expect(rows).toHaveLength(2)
			expect(new Set(Arr.map(rows, (row) => row.traceId))).toEqual(new Set([TRACE, ""]))
		}
	})
})

describeWithChdb("the Agent Sessions evaluation filter", () => {
	let root = ""
	let db: Chdb
	const params = {
		orgId: Schema.decodeSync(OrgId)(ORG),
		startTime: formatWarehouseDateTime(AT_MS - 3_600_000),
		endTime: formatWarehouseDateTime(AT_MS + 3_600_000),
	}
	const trace = (digit: string) => Str.repeat(32)(digit)
	const Ranked = Schema.Struct({ sessionId: Schema.String })
	const matching = (
		verdict: "pass" | "fail",
		name = "Context window",
		extra: { readonly toolNames?: ReadonlyArray<string> } = {},
	) => {
		const evaluation = { name, verdict }
		const ranked = decodeJsonEachRow(Ranked)(
			db.query(
				normalizeSqlForClickHouseClient(
					Compile.compileUnsafe(Integrations.aiSessionRankQuery({ evaluation, ...extra }), params)
						.sql,
				),
			),
		)
		// A usage sort ranks on the netted level instead: the same sessions must match there.
		const netted = decodeJsonEachRow(Ranked)(
			db.query(
				normalizeSqlForClickHouseClient(
					Compile.compileUnsafe(
						Integrations.aiSessionPageQuery({ evaluation, sortBy: "cost", ...extra }),
						params,
					).sql,
				),
			),
		)
		const ids = (rows: ReadonlyArray<{ readonly sessionId: string }>) =>
			Arr.sort(
				Arr.map(rows, (row) => row.sessionId),
				Str.Order,
			)
		expect(ids(netted)).toEqual(ids(ranked))
		return ids(ranked)
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-ai-evaluations-filter-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// sess-a, sess-b, sess-c, sess-e and sess-f carry a session id; trace 4 has none (`trace:` session).
		const sessions: ReadonlyArray<readonly [string, string]> = [
			[trace("1"), "sess-a"],
			[trace("2"), "sess-b"],
			[trace("3"), "sess-c"],
			[trace("4"), ""],
			[trace("5"), "sess-e"],
			[trace("6"), "sess-f"],
		]
		db.exec(
			`INSERT INTO ai_trace_index (OrgId, Timestamp, TraceId, SpanId, SessionId, IsLlmCall) VALUES ${Arr.join(
				Arr.map(
					sessions,
					([traceId, sessionId]) =>
						`('${ORG}', '${ts(AT_MS)}', '${traceId}', 'a1a1a1a1a1a1a1a1', '${sessionId}', 1)`,
				),
				", ",
			)}`,
		)
		const score = (
			name: string,
			extra: Readonly<Record<string, string>>,
			traceId: string,
			atMs = AT_MS,
		) =>
			insertLog(
				db,
				{ "event.name": "gen_ai.evaluation.result", "gen_ai.evaluation.name": name, ...extra },
				traceId,
				SPAN,
				atMs,
			)
		const fail = { "gen_ai.evaluation.score.label": "fail" }
		// sess-a: a failing score on its trace.
		score("Context window", fail, trace("1"))
		// sess-b: a session-scope failure naming it, emitted on sess-e's trace, which it does not file under.
		score(
			"Context window",
			{ ...fail, "maple_ai.evaluation.scope": "session", "maple_ai.evaluation.session.id": "sess-b" },
			trace("5"),
		)
		// sess-c: failed, then re-scored to pass under the same identifier.
		score(
			"Context window",
			{ ...fail, "maple_ai.evaluation.identifier": "judge-1" },
			trace("3"),
			AT_MS - 60_000,
		)
		score(
			"Context window",
			{ "gen_ai.evaluation.score.label": "pass", "maple_ai.evaluation.identifier": "judge-1" },
			trace("3"),
		)
		// The sessionless trace 4: a failing score on it.
		score("Context window", fail, trace("4"))
		// sess-f: another evaluator's failure.
		score("Relevance", fail, trace("6"))
		// sess-g: its first trace called `search_logs`, its second was graded and failed.
		db.exec(
			`INSERT INTO ai_trace_index (OrgId, Timestamp, TraceId, SpanId, SessionId, IsLlmCall, IsToolCall, ToolName) VALUES ('${ORG}', '${ts(AT_MS)}', '${trace("7")}', 'a1a1a1a1a1a1a1a1', 'sess-g', 0, 1, 'search_logs'), ('${ORG}', '${ts(AT_MS)}', '${trace("8")}', 'a1a1a1a1a1a1a1a1', 'sess-g', 1, 0, '')`,
		)
		score("Grounded answer", fail, trace("8"))
		// Judges score late: one written hours after the window ends counts, one past a day does not.
		score("Late judge", fail, trace("6"), AT_MS + 3 * 3_600_000)
		score("Late judge", fail, trace("1"), AT_MS + 30 * 3_600_000)
		// A response-only failure is out of the filter's scope.
		score("Context window", { ...fail, "gen_ai.response.id": "resp_9" }, "")
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("matches sessions by trace-filed and session-scope scores, latest verdict only", () => {
		expect(matching("fail")).toEqual(["sess-a", "sess-b", `trace:${trace("4")}`])

		// matches a re-scored session by its new verdict
		expect(matching("pass")).toEqual(["sess-c"])

		// matches a session whose tool and failing score are on different traces
		expect(matching("fail", "Grounded answer", { toolNames: ["search_logs"] })).toEqual(["sess-g"])

		// matches scores written up to a day after the window ends
		expect(matching("fail", "Late judge")).toEqual(["sess-f"])

		// matches only the named evaluator
		expect(matching("fail", "Relevance")).toEqual(["sess-f"])
		expect(matching("fail", "Unknown")).toEqual([])
	})
})
