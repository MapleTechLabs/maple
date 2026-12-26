import { assert, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	ConfigProvider,
	Effect,
	Layer,
	Number as Num,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { AwsAccountId, OrgId, UserId } from "@maple/primitives"
import { AfterResponse } from "@maple/backend-platform/after-response"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { executeSql, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { AwsConnectionService } from "../AwsConnectionService"
import { AwsEventsService } from "../AwsEventsService"
import { IntegrationCostLifecycle, IntegrationSecurityLifecycle } from "../integration-lifecycle-hooks"
import { AwsDeployEventHandler } from "./AwsDeployEventHandler"
import { AwsSecurityEventHandler } from "./event-handlers"
import { makeFakeAws, MAPLE_TEST_OIDC_KEY } from "./fake-aws"

const freshDb = useFreshTestDb()

const config = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.test/",
	MAPLE_API_BASE_URL: "https://api.maple.test/",
	MAPLE_AWS_OIDC_SIGNING_KEY: MAPLE_TEST_OIDC_KEY.privateKey,
}

const orgId = Schema.decodeSync(OrgId)("org_deploys")
const userId = Schema.decodeSync(UserId)("user_1")
const ACCOUNT = "123456789012"
const NOW = Date.parse("2026-12-23T00:00:00Z")
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const Value = Schema.Struct({
	stringValue: Schema.optionalKey(Schema.String),
	intValue: Schema.optionalKey(Schema.String),
})
const Attributes = Schema.Array(Schema.Struct({ key: Schema.String, value: Value }))
const Resource = Schema.Struct({ attributes: Attributes })
const decodeTraces = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			resourceSpans: Schema.Array(
				Schema.Struct({
					resource: Resource,
					scopeSpans: Schema.Array(
						Schema.Struct({
							spans: Schema.Array(
								Schema.Struct({
									traceId: Schema.String,
									spanId: Schema.String,
									parentSpanId: Schema.String,
									name: Schema.String,
									startTimeUnixNano: Schema.String,
									endTimeUnixNano: Schema.String,
									attributes: Attributes,
									status: Schema.Struct({ code: Schema.Number, message: Schema.String }),
									links: Schema.optionalKey(
										Schema.Array(
											Schema.Struct({ traceId: Schema.String, spanId: Schema.String }),
										),
									),
								}),
							),
						}),
					),
				}),
			),
		}),
	),
)
const decodeLogs = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			resourceLogs: Schema.Array(
				Schema.Struct({
					resource: Resource,
					scopeLogs: Schema.Array(
						Schema.Struct({
							logRecords: Schema.Array(
								Schema.Struct({
									timeUnixNano: Schema.String,
									severityText: Schema.String,
									body: Schema.Struct({ stringValue: Schema.String }),
									attributes: Attributes,
									traceId: Schema.optionalKey(Schema.String),
									spanId: Schema.optionalKey(Schema.String),
								}),
							),
						}),
					),
				}),
			),
		}),
	),
)

const attributesOf = (attributes: typeof Attributes.Type) =>
	Rec.fromEntries(
		Arr.map(attributes, ({ key, value }) => [key, value.stringValue ?? Number(value.intValue)] as const),
	)

interface Sent {
	readonly path: string
	readonly key: string
	readonly body: string
}

/** CloudWatch's pages of one stream, newest first, as `GetLogEvents` walks them backwards. */
type LogPages = ReadonlyArray<ReadonlyArray<{ readonly timestamp: number; readonly message: string }>>

const makeWorld = (
	options: { readonly logPages?: LogPages; readonly failingPage?: number | undefined } = {},
) => {
	const testDb = freshDb()
	const aws = makeFakeAws()
	const sent: Array<Sent> = []
	const logReads: Array<{ readonly host: string; readonly body: string }> = []
	const ingest = { status: 200, failNext: 0 }
	const pages = options.logPages ?? []
	const client = HttpClient.make((request) => {
		const url = new URL(request.url)
		const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
		const respond = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(request, response))
		if (url.host === "ingest.test") {
			sent.push({ path: url.pathname, key: request.headers["authorization"] ?? "", body })
			const failed = ingest.failNext > 0
			if (failed) ingest.failNext = Num.decrement(ingest.failNext)
			return respond(new Response("{}", { status: failed ? 503 : ingest.status }))
		}
		if (request.headers["x-amz-target"] === "Logs_20140328.GetLogEvents") {
			logReads.push({ host: url.host, body })
			const page = Number(/"nextToken":"b\/(\d+)"/u.exec(body)?.[1] ?? "0")
			if (page === options.failingPage) {
				return respond(Response.json({ __type: "AccessDeniedException" }, { status: 400 }))
			}
			return respond(
				Response.json(
					// AWS answers the start of the stream with the token it was asked with.
					{
						events: pages[page] ?? [],
						nextBackwardToken: `b/${page < pages.length ? page + 1 : page}`,
						nextForwardToken: "f/0",
					},
					{ headers: { "content-type": "application/x-amz-json-1.1" } },
				),
			)
		}
		return aws.client.execute(request)
	})
	const layer = Layer.mergeAll(
		Layer.effect(AwsEventsService, AwsEventsService.make).pipe(
			Layer.provide(Layer.effect(AwsDeployEventHandler, AwsDeployEventHandler.make)),
			Layer.provide(AwsSecurityEventHandler.noop),
		),
		Layer.effect(AwsConnectionService, AwsConnectionService.make),
	).pipe(
		Layer.provideMerge(OrgIngestKeysService.layer),
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(IntegrationSecurityLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
	)
	return { testDb, aws, sent, logReads, ingest, layer }
}
type World = ReturnType<typeof makeWorld>

/** A connection with the module on, whose rendered stack is deployed and checked. */
const connect = (world: World, modules: ReadonlyArray<"deploys" | "security"> = ["deploys"]) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const connections = yield* AwsConnectionService
		const accountId = Schema.decodeSync(AwsAccountId)(ACCOUNT)
		const created = yield* connections.create(orgId, userId, { accountId, modules: [...modules] })
		const setup = yield* connections.setup(orgId, created.id)
		world.aws.deploy(ACCOUNT, setup.cloudformationTemplate)
		yield* TestClock.adjust("10 seconds")
		const checked = yield* connections.check(orgId, created.id)
		const key = Option.getOrThrow(
			Option.fromNullishOr(/"EventsKey=([^"]+)"/u.exec(setup.setupScript)?.[1]),
		)
		const deliver = (event: Readonly<Record<string, unknown>>) =>
			AwsEventsService.use((events) =>
				Effect.flatMap(events.authenticate(created.id, key), (sender) =>
					events.accept(sender, encodeJson(event)),
				),
			)
		return { checked, deliver }
	})

/** AWS's envelope around `detail`. */
const envelope = (
	source: string,
	detailType: string,
	time: string,
	detail: Readonly<Record<string, unknown>>,
	resources: ReadonlyArray<string> = [],
) => ({
	version: "0",
	id: "c030038d-8c4d-6141-9545-00ff7b7153ab",
	"detail-type": detailType,
	source,
	account: ACCOUNT,
	time,
	region: "us-west-2",
	resources,
	detail,
})

const BUILD_ID = "shop:8745a7a9-c340-456a-9166-edf953571bab"
const phase = (type: string, start: string, end: string, status = "SUCCEEDED", context: string[] = []) => ({
	"phase-type": type,
	"phase-status": status,
	"start-time": `Sep 1, 2017 ${start} PM`,
	"end-time": `Sep 1, 2017 ${end} PM`,
	"phase-context": context,
})
const EXIT_1 = "COMMAND_EXECUTION_ERROR: Error while executing command: npm test. Reason: exit status 1"

/** A build as CodeBuild reports it, after the example in its user guide. */
const codeBuild = (status: string, overrides: Readonly<Record<string, unknown>> = {}) =>
	envelope("aws.codebuild", "CodeBuild Build State Change", "2017-09-01T16:14:28Z", {
		"build-status": status,
		"project-name": "shop",
		"build-id": `arn:aws:codebuild:us-west-2:${ACCOUNT}:build/${BUILD_ID}`,
		"additional-information": {
			environment: {
				image: "aws/codebuild/standard:7.0",
				"environment-variables": [
					{ name: "NPM_TOKEN", value: "npm_plaintext_secret", type: "PLAINTEXT" },
				],
			},
			"build-complete": true,
			initiator: "codepipeline/release",
			"build-start-time": "Sep 1, 2017 4:12:29 PM",
			"source-version": "main",
			source: {
				type: "GITHUB",
				location: "https://x-token-auth:source_plaintext_secret@github.com/acme/shop.git",
			},
			logs: {
				"group-name": "/aws/codebuild/shop",
				"stream-name": "8745a7a9-c340-456a-9166-edf953571bab",
			},
			phases: [
				phase("PROVISIONING", "4:12:29", "4:13:05", "SUCCEEDED", [": "]),
				status === "FAILED"
					? phase("BUILD", "4:13:05", "4:14:21", "FAILED", [EXIT_1])
					: phase("BUILD", "4:13:05", "4:14:21"),
				phase("POST_BUILD", "4:14:21", "4:14:21"),
				{ "phase-type": "COMPLETED", "start-time": "Sep 1, 2017 4:14:26 PM" },
			],
			...overrides,
		},
		"current-phase": "COMPLETED",
	})

const at = (time: string) => Date.parse(`2017-09-01T${time}Z`)

const spansOf = (sent: Sent | undefined) => {
	const [scope] = decodeTraces(sent?.body ?? "").resourceSpans
	return {
		resource: attributesOf(scope?.resource.attributes ?? []),
		spans: Arr.map(scope?.scopeSpans[0]?.spans ?? [], (span) => ({
			...span,
			attributes: attributesOf(span.attributes),
		})),
	}
}
const recordsOf = (sent: Sent | undefined) => {
	const [scope] = decodeLogs(sent?.body ?? "").resourceLogs
	return {
		resource: attributesOf(scope?.resource.attributes ?? []),
		records: Arr.map(scope?.scopeLogs[0]?.logRecords ?? [], (record) => ({
			...record,
			attributes: attributesOf(record.attributes),
		})),
	}
}

describe("AWS build and deployment events", () => {
	it.effect("stores a failed build as a trace, with the end of its log on the phases", () => {
		const world = makeWorld({
			logPages: [
				[
					// The phases after BUILD start in the second it fails in.
					{ timestamp: at("16:14:21.100"), message: "\u001b[31m1 failing\u001b[0m\n" },
					{
						timestamp: at("16:14:21.200"),
						message: "[Container] 2017/09/01 16:14:21 Phase complete: BUILD State: FAILED\n",
					},
					{ timestamp: at("16:14:21.210"), message: "still BUILD\n" },
					{
						timestamp: at("16:14:21.300"),
						message: "[Container] 2017/09/01 16:14:21 Entering phase POST_BUILD\n",
					},
					{ timestamp: at("16:14:21.310"), message: "cleaning up\n" },
				],
				[
					{ timestamp: at("16:12:40"), message: "Waiting for agent ping\n" },
					{ timestamp: at("16:12:41"), message: "\n" },
				],
			],
		})
		return Effect.gen(function* () {
			const { checked, deliver } = yield* connect(world)
			assert.deepStrictEqual(checked.grantedModules, ["deploys"])
			assert.isFalse(checked.setupOutdated)

			// The log is read only once EventBridge has its answer.
			const deferred: Array<Effect.Effect<void>> = []
			const receipt = yield* deliver(codeBuild("FAILED")).pipe(
				Effect.provideService(AfterResponse, (work) => Effect.sync(() => void deferred.push(work))),
			)
			assert.deepStrictEqual(receipt, { outcome: "stored" })
			assert.deepStrictEqual(
				Arr.map(world.sent, (request) => request.path),
				["/v1/traces"],
			)
			assert.lengthOf(world.logReads, 0)

			const { resource, spans } = spansOf(world.sent[0])
			assert.deepInclude(resource, {
				"service.name": "aws-codebuild",
				"cloud.region": "us-west-2",
				"cloud.account.id": ACCOUNT,
				maple_aws_connection_id: checked.id,
				"vcs.repository.url.full": "https://github.com/acme/shop",
			})
			assert.match(String(resource["maple_source_id"]), /^src_/)
			assert.deepStrictEqual(
				Arr.map(spans, (span) => [span.name, span.status.code]),
				[
					["RUN shop", 2],
					["PROVISIONING", 1],
					["BUILD", 2],
					["POST_BUILD", 1],
				],
			)
			const [root, provisioning, build, postBuild] = spans
			assert.deepInclude(root?.attributes, {
				"cicd.pipeline.name": "shop",
				"cicd.pipeline.run.id": BUILD_ID,
				"cicd.pipeline.result": "failure",
				"vcs.ref.head.name": "main",
				"maple.cicd.failure.reason": `BUILD: ${EXIT_1}`,
			})
			assert.strictEqual(root?.startTimeUnixNano, `${at("16:12:29")}000000`)
			assert.strictEqual(root?.endTimeUnixNano, `${at("16:14:28")}000000`)
			assert.strictEqual(build?.parentSpanId, root?.spanId)
			// A build's environment variables may hold secrets.
			assert.notInclude(world.sent[0]?.body, "npm_plaintext_secret")
			assert.notInclude(world.sent[0]?.body, "source_plaintext_secret")

			yield* Effect.forEach(deferred, (work) => work, { discard: true })
			assert.deepStrictEqual(
				Arr.map(world.logReads, (read) => read.host),
				Arr.makeBy(3, () => "logs.us-west-2.amazonaws.com"),
			)
			const { records } = recordsOf(world.sent[1])
			assert.deepStrictEqual(
				Arr.map(records, (record) => [record.body.stringValue, record.severityText, record.spanId]),
				[
					["Waiting for agent ping", "INFO", provisioning?.spanId],
					["1 failing", "INFO", build?.spanId],
					[
						"[Container] 2017/09/01 16:14:21 Phase complete: BUILD State: FAILED",
						"ERROR",
						build?.spanId,
					],
					["still BUILD", "INFO", build?.spanId],
					["[Container] 2017/09/01 16:14:21 Entering phase POST_BUILD", "INFO", postBuild?.spanId],
					["cleaning up", "INFO", postBuild?.spanId],
				],
			)
			assert.strictEqual(world.sent[1]?.key, world.sent[0]?.key)

			// EventBridge may deliver twice: the second lands on the same spans.
			yield* deliver(codeBuild("FAILED"))
			assert.strictEqual(world.sent[2]?.body, world.sent[0]?.body)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("sends the end of a long build log first, and a failed batch again", () => {
		const world = makeWorld({
			logPages: [
				Arr.makeBy(1500, (index) => ({
					timestamp: at("16:13:20") + index,
					message: `line ${index}`,
				})),
			],
		})
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world)
			const deferred: Array<Effect.Effect<void>> = []
			yield* deliver(codeBuild("FAILED")).pipe(
				Effect.provideService(AfterResponse, (work) => Effect.sync(() => void deferred.push(work))),
			)
			world.ingest.failNext = 1
			yield* Effect.forEach(deferred, (work) => work, { discard: true })
			const batches = Arr.map(Arr.drop(world.sent, 1), (sent) => recordsOf(sent).records)
			assert.strictEqual(batches[0]?.[0]?.body.stringValue, "line 1000")
			assert.lengthOf(batches, 3)
			assert.deepStrictEqual(Arr.map(batches, (batch) => batch.length).sort(), [1000, 500, 500])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("says a log is cut only when there is more than it keeps", () => {
		const page = (index: number) => [{ timestamp: at("16:14:00") - index, message: `page ${index}` }]
		const linesOf = (pageCount: number, failingPage?: number) => {
			const world = makeWorld({ logPages: Arr.makeBy(pageCount, page), failingPage })
			return Effect.gen(function* () {
				const { deliver } = yield* connect(world)
				yield* deliver(codeBuild("FAILED"))
				const { records } = recordsOf(world.sent[1])
				return Arr.map(records, (record) => Str.slice(0, 13)(record.body.stringValue))
			}).pipe(Effect.provide(world.layer))
		}
		return Effect.gen(function* () {
			const kept = ["page 4", "page 3", "page 2", "page 1", "page 0"]
			assert.deepStrictEqual(yield* linesOf(5), kept)
			assert.deepStrictEqual(yield* linesOf(6), ["Log truncated", ...kept])
			// The page past the kept ones only answers that question: its failure loses nothing.
			assert.deepStrictEqual(yield* linesOf(6, 5), ["Log truncated", ...kept])
			// A page that fails on the way keeps the newer ones, which say why the build failed.
			assert.deepStrictEqual(yield* linesOf(6, 2), ["Log truncated", "page 1", "page 0"])
		})
	})

	it.effect("reads no log for a build that passed or that logs outside CodeBuild's groups", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world)
			yield* deliver(codeBuild("SUCCEEDED"))
			yield* deliver(codeBuild("STOPPED"))
			yield* deliver(codeBuild("FAILED", { logs: { "group-name": "team/ci", "stream-name": "s" } }))
			yield* deliver(codeBuild("FAILED", { logs: null }))
			assert.lengthOf(world.sent, 4)
			assert.lengthOf(world.logReads, 0)
			assert.deepStrictEqual(
				Arr.map(world.sent, (request) => spansOf(request).spans[0]?.status.code),
				[1, 0, 2, 2],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("puts a pipeline's run and its actions on one trace, linked to the build", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world)
			const run = {
				pipeline: "release",
				"execution-id": "12345678-1234-5678-abcd-12345678abcd",
				version: 4.0,
				"pipeline-execution-attempt": 1.0,
				state: "FAILED",
			}
			yield* deliver(
				envelope(
					"aws.codepipeline",
					"CodePipeline Action Execution State Change",
					"2020-01-31T18:55:43Z",
					{
						...run,
						"start-time": "2020-01-31T18:50:00.981Z",
						stage: "Build",
						action: "Test",
						"action-execution-id": "47f821c5-a902-44b2-ae61-b878d31ecd21",
						"execution-result": {
							"external-execution-url": "https://example.test/build",
							"external-execution-summary": "Build terminated with state: FAILED",
							"external-execution-id": BUILD_ID,
							"error-code": "JobFailed",
						},
						region: "us-west-2",
						type: { owner: "AWS", provider: "CodeBuild", category: "Build", version: "1" },
					},
				),
			)
			yield* deliver(
				envelope(
					"aws.codepipeline",
					"CodePipeline Pipeline Execution State Change",
					"2020-01-31T18:55:44Z",
					{ ...run, "start-time": "2020-01-31T18:49:59.208Z" },
				),
			)
			yield* deliver(codeBuild("FAILED"))
			const action = spansOf(world.sent[0]).spans[0]
			const root = spansOf(world.sent[1]).spans[0]
			const build = spansOf(world.sent[2]).spans[0]
			assert.strictEqual(action?.traceId, root?.traceId)
			assert.strictEqual(action?.parentSpanId, root?.spanId)
			assert.strictEqual(root?.parentSpanId, "")
			assert.strictEqual(action?.status.message, "Build terminated with state: FAILED")
			assert.deepStrictEqual(action?.links, [
				{ traceId: build?.traceId ?? "", spanId: build?.spanId ?? "" },
			])
			assert.strictEqual(root?.startTimeUnixNano, `${Date.parse("2020-01-31T18:49:59.208Z")}000000`)

			// A retry of the same execution is a run of its own.
			yield* deliver(
				envelope(
					"aws.codepipeline",
					"CodePipeline Pipeline Execution State Change",
					"2020-01-31T19:55:44Z",
					{ ...run, state: "SUCCEEDED", "pipeline-execution-attempt": 2.0 },
				),
			)
			assert.notStrictEqual(
				spansOf(Arr.last(world.sent).pipe(Option.getOrUndefined)).spans[0]?.traceId,
				root?.traceId,
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("logs ECS deployments and the tasks that failed under their service", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world)
			const deployment = (eventName: string, reason: string) =>
				envelope(
					"aws.ecs",
					"ECS Deployment State Change",
					"2020-05-23T12:31:14Z",
					{ eventType: "ERROR", eventName, deploymentId: "ecs-svc/123", reason },
					[`arn:aws:ecs:us-west-2:${ACCOUNT}:service/default/checkout`],
				)
			const task = (detail: Readonly<Record<string, unknown>>) =>
				envelope("aws.ecs", "ECS Task State Change", "2025-05-06T11:02:34Z", {
					clusterArn: `arn:aws:ecs:us-west-2:${ACCOUNT}:cluster/default`,
					taskArn: `arn:aws:ecs:us-west-2:${ACCOUNT}:task/default/a1173316d40a45dea9`,
					taskDefinitionArn: `arn:aws:ecs:us-west-2:${ACCOUNT}:task-definition/checkout-task:5`,
					group: "service:checkout",
					startedBy: "ecs-svc/123",
					launchType: "FARGATE",
					lastStatus: "STOPPED",
					stoppedAt: "2025-05-06T11:02:30.5Z",
					...detail,
				})
			const last = () => recordsOf(Arr.last(world.sent).pipe(Option.getOrUndefined))

			yield* deliver(
				deployment(
					"SERVICE_DEPLOYMENT_FAILED",
					"ECS deployment circuit breaker: tasks failed to start.",
				),
			)
			assert.deepInclude(last().resource, {
				"service.name": "checkout",
				"cloud.platform": "aws_ecs",
				"aws.ecs.cluster.name": "default",
			})
			assert.strictEqual(
				last().records[0]?.body.stringValue,
				"ECS deployment failed: ECS deployment circuit breaker: tasks failed to start.",
			)
			assert.strictEqual(last().records[0]?.severityText, "ERROR")
			yield* deliver(deployment("SERVICE_DEPLOYMENT_COMPLETED", "ECS deployment 123 completed."))
			assert.strictEqual(last().records[0]?.severityText, "INFO")

			const pull = "CannotPullContainerError: pull image manifest has been retried 5 time(s)"
			yield* deliver(
				task({
					stopCode: "TaskFailedToStart",
					stoppedReason: pull,
					containers: [{ name: "web", lastStatus: "STOPPED" }],
				}),
			)
			assert.strictEqual(last().records[0]?.body.stringValue, `ECS task failed to start: ${pull}`)
			assert.strictEqual(last().resource["service.name"], "checkout")
			assert.strictEqual(
				last().records[0]?.timeUnixNano,
				`${Date.parse("2025-05-06T11:02:30.5Z")}000000`,
			)

			const crashed = (containers: ReadonlyArray<Readonly<Record<string, unknown>>>, rest = {}) =>
				task({
					stopCode: "EssentialContainerExited",
					stoppedReason: "Essential container in task exited",
					containers,
					...rest,
				})
			yield* deliver(
				crashed([
					{ name: "sidecar", exitCode: 143 },
					{ name: "web", exitCode: 1 },
				]),
			)
			assert.strictEqual(
				last().records[0]?.body.stringValue,
				"ECS task crashed: container web exited with code 1",
			)
			assert.deepInclude(last().records[0]?.attributes, {
				"container.name": "web",
				"process.exit.code": 1,
				"aws.ecs.task.family": "checkout-task",
				"aws.ecs.task.revision": "5",
				"maple.aws.event_id": "c030038d-8c4d-6141-9545-00ff7b7153ab",
			})
			// Out of memory is a SIGKILL of its own, and a task no service runs goes by its family.
			yield* deliver(
				crashed([{ name: "web", exitCode: 137, reason: "OutOfMemoryError: Container killed" }], {
					group: "family:checkout-task",
				}),
			)
			assert.strictEqual(
				last().records[0]?.body.stringValue,
				"ECS task crashed: container web exited with code 137: OutOfMemoryError: Container killed",
			)
			assert.strictEqual(last().resource["service.name"], "checkout-task")

			// A service's task is not meant to finish: the clean exit is a helper's.
			yield* deliver(
				crashed([
					{ name: "init", exitCode: 0 },
					{ name: "web", exitCode: 137 },
				]),
			)
			assert.strictEqual(
				last().records[0]?.body.stringValue,
				"ECS task crashed: container web exited with code 137",
			)

			const kept = world.sent.length
			// A job that finished takes its sidecar down with it.
			assert.deepStrictEqual(
				yield* deliver(
					crashed(
						[
							{ name: "job", exitCode: 0 },
							{ name: "sidecar", exitCode: 137 },
						],
						{ group: "family:checkout-task" },
					),
				),
				{ outcome: "ignored", reason: "clean_exit" },
			)
			assert.lengthOf(world.sent, kept)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("has EventBridge retry only what a retry can deliver", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world)
			world.ingest.status = 503
			const failed = yield* Effect.flip(deliver(codeBuild("SUCCEEDED")))
			assert.strictEqual(failed._tag, "@maple/http/errors/IntegrationsPersistenceError")
			world.ingest.status = 402
			assert.deepStrictEqual(yield* deliver(codeBuild("SUCCEEDED")), {
				outcome: "ignored",
				reason: "ingest_refused",
			})
			world.ingest.status = 200
			const before = world.sent.length
			assert.deepStrictEqual(yield* deliver({ ...codeBuild("SUCCEEDED"), account: "999999999999" }), {
				outcome: "ignored",
				reason: "other_account",
			})
			assert.deepStrictEqual(yield* deliver({ ...codeBuild("SUCCEEDED"), detail: {} }), {
				outcome: "ignored",
				reason: "unreadable_event",
			})
			yield* Effect.promise(() => executeSql(world.testDb, "UPDATE sources SET paused_at = now()", []))
			assert.deepStrictEqual(yield* deliver(codeBuild("SUCCEEDED")), {
				outcome: "ignored",
				reason: "source_paused",
			})
			assert.lengthOf(world.sent, before)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("is granted only by a stack that sends events", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { checked } = yield* connect(world)
			const connections = yield* AwsConnectionService
			const setup = yield* connections.setup(orgId, checked.id)
			// The template alone, as the console deploys it: no key, so no event rule.
			world.aws.deploy(ACCOUNT, setup.cloudformationTemplate, { sendsEvents: false })
			yield* TestClock.adjust("10 seconds")
			const console = yield* connections.check(orgId, checked.id)
			assert.deepStrictEqual(console.grantedModules, [])
			assert.isTrue(console.setupOutdated)
			assert.notInclude(setup.terraform, "logs:GetLogEvents")
			assert.include(setup.terraform, "Not in this file: Builds and deploys")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps nothing while the module is off", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const { deliver } = yield* connect(world, ["security"])
			assert.deepStrictEqual(yield* deliver(codeBuild("FAILED")), {
				outcome: "ignored",
				reason: "module_off",
			})
			assert.lengthOf(world.sent, 0)
		}).pipe(Effect.provide(world.layer))
	})
})
