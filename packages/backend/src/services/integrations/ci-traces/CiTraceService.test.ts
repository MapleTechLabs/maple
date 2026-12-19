import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend/testing/nth"
import type { WorkflowJobJob, WorkflowRunJob } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/domain/http"
import type { OrgIngestKeyRow } from "@maple/db/tables"
import { makeExpiringStore } from "@maple/backend/platform/expiring-store"
import { SharedIngestKeysMemo } from "@maple/backend/services/org/shared-ingest-keys-memo"
import {
	Number as Num,
	DateTime,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Schema,
	Stream,
	Tracer,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"

import { WorkflowEventSink } from "@maple/backend/services/integrations/vcs/WorkflowEventSink"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { CiTraceSinkWith } from "./CiTraceService"
import { type IngestRefusal, SharedIngestRefusals } from "./ingest-refusals"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = Schema.decodeSync(OrgId)("org_ci")

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_INGEST_PUBLIC_URL: "https://ingest.test/",
		}),
	)

const OtlpKeyValue = Schema.Struct({
	key: Schema.String,
	value: Schema.Struct({
		stringValue: Schema.optionalKey(Schema.String),
		intValue: Schema.optionalKey(Schema.String),
	}),
})
const OtlpRequest = Schema.Struct({
	resourceSpans: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({ attributes: Schema.Array(OtlpKeyValue) }),
			scopeSpans: Schema.Array(
				Schema.Struct({
					spans: Schema.Array(
						Schema.Struct({
							traceId: Schema.String,
							spanId: Schema.String,
							parentSpanId: Schema.String,
							name: Schema.String,
							kind: Schema.Number,
							startTimeUnixNano: Schema.String,
							endTimeUnixNano: Schema.String,
							attributes: Schema.Array(OtlpKeyValue),
							status: Schema.Struct({ code: Schema.Number, message: Schema.String }),
							events: Schema.optionalKey(
								Schema.Array(
									Schema.Struct({
										name: Schema.String,
										attributes: Schema.Array(OtlpKeyValue),
									}),
								),
							),
						}),
					),
				}),
			),
		}),
	),
})
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(OtlpRequest))
type OtlpRequest = typeof OtlpRequest.Type

const OtlpLogsRequest = Schema.Struct({
	resourceLogs: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({ attributes: Schema.Array(OtlpKeyValue) }),
			scopeLogs: Schema.Array(
				Schema.Struct({
					logRecords: Schema.Array(
						Schema.Struct({
							timeUnixNano: Schema.String,
							severityText: Schema.String,
							body: Schema.Struct({ stringValue: Schema.String }),
							attributes: Schema.Array(OtlpKeyValue),
							traceId: Schema.String,
							spanId: Schema.String,
						}),
					),
				}),
			),
		}),
	),
})
const decodeLogsRequest = Schema.decodeUnknownSync(Schema.fromJsonString(OtlpLogsRequest))
type OtlpLogsRequest = typeof OtlpLogsRequest.Type

interface IngestCall {
	readonly url: string
	readonly authorization: string | null
	readonly body: OtlpRequest
}

/**
 * Records every ingest POST and answers with the next status in `statuses` (the last one repeats).
 * Log batches go to `logCalls` instead of `calls`.
 */
const recordingFetch =
	(
		calls: Array<IngestCall>,
		statuses: ReadonlyArray<number> = [200],
		logCalls: Array<OtlpLogsRequest> = [],
	): typeof fetch =>
	async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const text = await new Response(init?.body ?? null).text()
		if (Str.endsWith("/v1/logs")(url)) {
			logCalls.push(decodeLogsRequest(text))
			return new Response("{}", { status: 200 })
		}
		calls.push({
			url,
			authorization: new Headers(init?.headers).get("authorization"),
			body: decodeRequest(text),
		})
		const status = statuses[Num.ReducerMin.combine(calls.length - 1, statuses.length - 1)] ?? 200
		return new Response("{}", { status })
	}

const sinkLayer = (testDb: TestDb, fetchStub: typeof fetch) =>
	CiTraceSinkWith.pipe(
		Layer.provide(Layer.mergeAll(FetchHttpClient.layer, OrgIngestKeysService.layer)),
		Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchStub)),
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(makeConfig()),
	)

const keysLayer = (testDb: TestDb) =>
	OrgIngestKeysService.layer.pipe(
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(makeConfig()),
	)

const run: WorkflowRunJob = {
	kind: "workflow-run",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	runId: "9001",
	runAttempt: 1,
	runNumber: 314,
	workflowName: "CI",
	workflowPath: ".github/workflows/ci.yml",
	triggerEvent: "pull_request",
	conclusion: "failure",
	headBranch: "feat/x",
	headSha: "abc",
	actorLogin: "octocat",
	pullRequestNumbers: [612],
	url: "https://github.com/octo/repo/actions/runs/9001",
	startedAtMs: 1_700_000_000_000,
	completedAtMs: 1_700_000_300_000,
}

const job: WorkflowJobJob = {
	kind: "workflow-job",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	runId: "9001",
	runAttempt: 1,
	jobId: "555",
	name: "test",
	workflowName: "CI",
	conclusion: "failure",
	headBranch: "feat/x",
	headSha: "abc",
	runnerName: "GitHub Actions 12",
	labels: ["ubuntu-latest"],
	url: "https://github.com/octo/repo/actions/runs/9001/job/555",
	queuedAtMs: 1_700_000_010_000,
	startedAtMs: 1_700_000_040_000,
	completedAtMs: 1_700_000_200_000,
	steps: [
		{
			number: 1,
			name: "Install",
			conclusion: "success",
			startedAtMs: 1_700_000_040_000,
			completedAtMs: 1_700_000_060_000,
		},
		{
			number: 2,
			name: "Test",
			conclusion: "failure",
			startedAtMs: 1_700_000_060_000,
			completedAtMs: 1_700_000_199_000,
		},
	],
}

const recordsOf = (calls: ReadonlyArray<OtlpLogsRequest>) =>
	Arr.flatMap(calls, (call) =>
		Arr.flatMap(call.resourceLogs, (rl) => Arr.flatMap(rl.scopeLogs, (sl) => sl.logRecords)),
	)

/** Stamps a log line at `ms` after the job started, the way the runner does. */
const stamped = (ms: number, text: string) =>
	`${Str.replace("Z", "0000Z")(DateTime.formatIso(DateTime.makeUnsafe(job.startedAtMs + ms)))} ${text}`

const spansOf = (call: IngestCall) =>
	Arr.flatMap(call.body.resourceSpans, (rs) => Arr.flatMap(rs.scopeSpans, (ss) => ss.spans))
/** A job's spans in the order the sink writes them: the job, its wait for a runner, then its two steps. */
const jobSpans = (call: IngestCall) => {
	const spans = spansOf(call)
	return {
		jobSpan: nth(spans, 0),
		queueSpan: nth(spans, 1),
		installStep: nth(spans, 2),
		testStep: nth(spans, 3),
	}
}
const attr = (attributes: OtlpRequest["resourceSpans"][number]["resource"]["attributes"], key: string) => {
	const value = Option.getOrUndefined(
		Option.map(
			Arr.findFirst(attributes, (kv) => kv.key === key),
			(kv) => kv.value,
		),
	)
	return value?.stringValue ?? value?.intValue
}

describe("CiTraceService", () => {
	it.live("writes a run and its job into one trace: run → job → steps", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			// Jobs finish before their run, so the job arrives first.
			yield* sink.onWorkflowJob(orgId, job, [])
			yield* sink.onWorkflowRun(orgId, run)

			assert.strictEqual(calls.length, 2)
			assert.strictEqual(nth(calls, 0).url, "https://ingest.test/v1/traces")
			assert.match(nth(calls, 0).authorization ?? "", /^Bearer maple_pk_/)
			assert.strictEqual(nth(calls, 0).authorization, nth(calls, 1).authorization)

			const { jobSpan, queueSpan, installStep, testStep } = jobSpans(nth(calls, 0))
			const runSpan = nth(spansOf(nth(calls, 1)), 0)
			assert.strictEqual(runSpan.parentSpanId, "")
			assert.strictEqual(queueSpan.parentSpanId, jobSpan.spanId)
			assert.strictEqual(jobSpan.traceId, runSpan.traceId)
			assert.strictEqual(jobSpan.parentSpanId, runSpan.spanId)
			assert.strictEqual(installStep.parentSpanId, jobSpan.spanId)
			assert.strictEqual(testStep.parentSpanId, jobSpan.spanId)
			assert.match(runSpan.traceId, /^[0-9a-f]{32}$/)
			assert.match(jobSpan.spanId, /^[0-9a-f]{16}$/)

			assert.deepStrictEqual(
				[runSpan.name, jobSpan.name, queueSpan.name, installStep.name, testStep.name],
				["RUN CI", "test", "Waiting for a runner", "Install", "Test"],
			)
			// The job span covers its 30s wait for a runner, which the queue span shows.
			assert.strictEqual(jobSpan.startTimeUnixNano, "1700000010000000000")
			assert.strictEqual(jobSpan.endTimeUnixNano, "1700000200000000000")
			assert.strictEqual(queueSpan.startTimeUnixNano, "1700000010000000000")
			assert.strictEqual(queueSpan.endTimeUnixNano, "1700000040000000000")
			assert.strictEqual(attr(jobSpan.attributes, "maple.cicd.queue_duration_ms"), "30000")
			assert.strictEqual(attr(runSpan.attributes, "vcs.change.id"), "612")
			assert.strictEqual(
				attr(nth(nth(calls, 1).body.resourceSpans, 0).resource.attributes, "service.name"),
				"github-actions",
			)
			assert.strictEqual(
				attr(nth(nth(calls, 1).body.resourceSpans, 0).resource.attributes, "vcs.repository.name"),
				"repo",
			)
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch(calls))))
	})

	it.live("prefers a failure that says where over a bare summary", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			yield* sink.onWorkflowJob(orgId, job, [
				{ level: "failure", message: "Tests failed", title: null, path: null, startLine: null },
				{
					level: "failure",
					message: "expected 2 to be 3",
					title: null,
					path: "src/a.test.ts",
					startLine: 4,
				},
			])
			assert.strictEqual(
				nth(spansOf(nth(calls, 0)), 0).status.message,
				"src/a.test.ts:4: expected 2 to be 3",
			)
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch(calls))))
	})

	it.live("puts a re-run attempt in its own trace", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			yield* sink.onWorkflowRun(orgId, run)
			yield* sink.onWorkflowRun(orgId, { ...run, runAttempt: 2 })
			assert.notStrictEqual(
				nth(spansOf(nth(calls, 0)), 0).traceId,
				nth(spansOf(nth(calls, 1)), 0).traceId,
			)
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch(calls))))
	})

	it.live("holds a refused org: later CI spans are not posted and its job log is not read", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		let logReads = 0
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			yield* sink.onWorkflowRun(orgId, run)
			yield* sink.onWorkflowJob(orgId, job, [])
			yield* sink.onWorkflowJobLog(
				orgId,
				job,
				Stream.fromEffect(
					Effect.sync(() => {
						logReads += 1
						return stamped(0, "ok")
					}),
				),
			)
			assert.deepStrictEqual([calls.length, logReads], [1, 0])
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch(calls, [403]))))
	})

	it.live("after a key rotation elsewhere, drops the stale memoized key and sends once more", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			// The isolate memo the queue consumer shares across batches.
			const memo = Layer.succeed(SharedIngestKeysMemo, yield* makeExpiringStore<OrgIngestKeyRow>())
			const batch = sinkLayer(testDb, recordingFetch(calls, [200, 401, 200])).pipe(Layer.provide(memo))
			const emitJob = WorkflowEventSink.use((sink) => sink.onWorkflowJob(orgId, job, []))
			yield* emitJob.pipe(Effect.provide(batch))
			// The rotation runs in another graph with its own memo, as the HTTP route does.
			const rotated = yield* OrgIngestKeysService.use((keys) =>
				keys.rerollPublic(orgId, Schema.decodeSync(UserId)("user_rotates")),
			).pipe(Effect.provide(keysLayer(testDb)))
			yield* emitJob.pipe(Effect.provide(batch))
			assert.deepStrictEqual(
				Arr.map(calls, (call) => call.authorization),
				[nth(calls, 0).authorization, nth(calls, 0).authorization, `Bearer ${rotated.publicKey}`],
			)
			assert.notStrictEqual(
				rotated.publicKey,
				Option.getOrUndefined(
					Option.map(
						Option.fromNullishOr(nth(calls, 0).authorization),
						Str.slice("Bearer ".length),
					),
				),
			)
		})
	})

	it.live("ends the hold once the refused key is rotated, and sends with the new key", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			// The isolate caches the queue consumer shares across batches.
			const caches = Layer.mergeAll(
				Layer.succeed(SharedIngestKeysMemo, yield* makeExpiringStore<OrgIngestKeyRow>()),
				Layer.succeed(SharedIngestRefusals, yield* makeExpiringStore<IngestRefusal>()),
			)
			const batch = sinkLayer(testDb, recordingFetch(calls, [403, 200])).pipe(Layer.provide(caches))
			const emitJob = WorkflowEventSink.use((sink) => sink.onWorkflowJob(orgId, job, []))
			yield* emitJob.pipe(Effect.provide(batch))
			const rotated = yield* OrgIngestKeysService.use((keys) =>
				keys.rerollPublic(orgId, Schema.decodeSync(UserId)("user_rotates")),
			).pipe(Effect.provide(keysLayer(testDb)))
			yield* emitJob.pipe(Effect.provide(batch))
			assert.deepStrictEqual(
				Arr.map(calls, (call) => call.authorization),
				[nth(calls, 0).authorization, `Bearer ${rotated.publicKey}`],
			)
		})
	})

	it.live("does not re-read the key or resend after a 403", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<IngestCall> = []
		return Effect.gen(function* () {
			yield* WorkflowEventSink.use((sink) => sink.onWorkflowJob(orgId, job, []))
			assert.strictEqual(calls.length, 1)
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch(calls, [403, 200]))))
	})

	it.live("places lines on the step that printed them when steps share a second", () => {
		const testDb = createTestDb(trackedDbs)
		const logCalls: Array<OtlpLogsRequest> = []
		// The step layout of a real Maple CI job: the API gives whole seconds, skipped steps take the
		// next step's start, and the post steps all start and end in one second.
		const at = (seconds: number) => job.startedAtMs + seconds * 1000
		const step = (number: number, name: string, start: number, end: number, conclusion = "success") => ({
			number,
			name,
			conclusion,
			startedAtMs: at(start),
			completedAtMs: at(end),
		})
		const tied: WorkflowJobJob = {
			...job,
			steps: [
				step(2, "Run actions/checkout", 0, 0),
				step(3, "Run ./.github/actions/setup", 0, 20),
				step(4, "Read Playwright version", 20, 20, "skipped"),
				step(5, "Cache Chromium", 20, 20, "skipped"),
				step(7, "Run bounded test lane", 20, 151),
				// Named "Post …" but not a post step: only a step's own header opens it.
				step(8, "Post the PR comment", 151, 152),
				step(13, "Post Run ./.github/actions/setup", 152, 152),
				step(14, "Post Run actions/checkout", 152, 152),
				step(15, "Complete job", 152, 152),
			],
		}
		const lines = [
			stamped(10, "##[group]Run actions/checkout@v5"),
			stamped(100, "##[group]Run ./.github/actions/setup"),
			stamped(20_348, "Cache restored"),
			stamped(20_359, "##[group]Run bun run test"),
			stamped(90_000, "RUN v4 /home/runner/work/maple"),
			stamped(151_010, "Test Files  12 passed (12)"),
			stamped(151_900, "##[group]Run actions/github-script@v8"),
			stamped(152_010, "Comment updated"),
			stamped(152_059, "Post job cleanup."),
			stamped(152_282, "Cache hit for: turbogha"),
			stamped(152_470, "Post job cleanup."),
			stamped(152_520, "[command]/usr/bin/git version"),
			stamped(152_760, "Cleaning up orphan processes"),
		]
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			yield* sink.onWorkflowJobLog(orgId, tied, Stream.fromIterable(lines))

			assert.deepStrictEqual(
				Arr.map(recordsOf(logCalls), (record) => [
					record.body.stringValue,
					attr(record.attributes, "cicd.pipeline.task.name"),
				]),
				[
					["Run actions/checkout@v5", "Run actions/checkout"],
					["Run ./.github/actions/setup", "Run ./.github/actions/setup"],
					["Cache restored", "Run ./.github/actions/setup"],
					["Run bun run test", "Run bounded test lane"],
					["RUN v4 /home/runner/work/maple", "Run bounded test lane"],
					["Test Files  12 passed (12)", "Run bounded test lane"],
					["Run actions/github-script@v8", "Post the PR comment"],
					["Comment updated", "Post the PR comment"],
					["Post job cleanup.", "Post Run ./.github/actions/setup"],
					["Cache hit for: turbogha", "Post Run ./.github/actions/setup"],
					["Post job cleanup.", "Post Run actions/checkout"],
					["[command]/usr/bin/git version", "Post Run actions/checkout"],
					["Cleaning up orphan processes", "Complete job"],
				],
			)
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch([], [200], logCalls))))
	})

	it.live("records a log that cannot be read on its span, without failing the webhook job", () => {
		const testDb = createTestDb(trackedDbs)
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		return Effect.gen(function* () {
			const sink = yield* WorkflowEventSink
			yield* sink
				.onWorkflowJobLog(orgId, job, Stream.fail("log download reset"))
				.pipe(Effect.provideService(Tracer.Tracer, tracer))
			const emitLog = Option.getOrThrow(
				Arr.findFirst(spans, (span) => span.name === "CiTraceService.emitLog"),
			)
			assert.strictEqual(emitLog.status._tag, "Ended")
			if (emitLog.status._tag !== "Ended") return
			assert.isTrue(Exit.isFailure(emitLog.status.exit))
			assert.strictEqual(emitLog.attributes.get("maple.cicd.outcome"), "log_failed")
		}).pipe(Effect.provide(sinkLayer(testDb, recordingFetch([]))))
	})
})
