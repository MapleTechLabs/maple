import { afterEach, assert, describe, it } from "@effect/vitest"
import { VcsQueueError, type VcsSyncJob } from "@maple/domain/http"
import { Array as Arr, Context, Effect, Layer, Order, Stream } from "effect"
import { HttpRouter } from "effect/http"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { VcsWebhookDedupeService } from "@maple/backend/services/integrations/vcs/VcsWebhookDedupeService"
import { VCS_WEBHOOK_MAX_BYTES, VcsWebhookRouter } from "./vcs.http"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const PATH = "http://api.localhost/api/integrations/github/webhook"
const SIGNATURE = { "x-hub-signature-256": "sha256=00" }

const SAMPLE_JOB: VcsSyncJob = {
	kind: "branch-event",
	provider: "github",
	externalInstallationId: "123",
	externalRepoId: "456",
	action: "created",
	branch: "feat/test",
}

/** A body that fails as soon as anything pulls it. */
const unreadableBody = () =>
	new ReadableStream<Uint8Array>({
		pull: (controller) => controller.error(new Error("the body was read")),
	})

const makeHandler = (options?: {
	readonly jobs?: ReadonlyArray<VcsSyncJob>
	readonly sendBatch?: (jobs: ReadonlyArray<VcsSyncJob>) => Effect.Effect<void, VcsQueueError>
	readonly dedupeLayer?: Layer.Layer<VcsWebhookDedupeService>
}) => {
	const delivered: Array<string> = []
	const enqueued: Array<ReadonlyArray<VcsSyncJob>> = []
	const unused = () => Effect.die("not used by the webhook route")
	const provider: VcsProviderClient = {
		id: "github",
		reviewerMention: "@maple-review-bot",
		webhookSignatureHeader: "x-hub-signature-256",
		webhookToJobs: (input) => Effect.sync(() => (delivered.push(input.rawBody), options?.jobs ?? [])),
		fetchRepositories: unused,
		fetchCommits: unused,
		fetchBranches: unused,
		fetchCommit: unused,
		fetchPullRequests: unused,
		fetchPullRequest: unused,
		fetchPullRequestFiles: unused,
		fetchReviewThreads: unused,
		resolveReviewThread: unused,
		unresolveReviewThread: unused,
		hideEarlierComments: unused,
		fetchChangesSince: unused,
		fetchPullRequestHead: unused,
		postPullRequestReply: unused,
		reactToComment: unused,
		fetchCommenterPermission: unused,
		commitFiles: unused,
		fetchPullRequestContext: unused,
		publishPullRequestReview: unused,
		withdrawPullRequestApprovals: unused,
		writePullRequestCheck: unused,
		writePullRequestSummaryComment: unused,
		searchCode: unused,
		resolveRef: unused,
		fetchCloneCredentials: unused,
		fetchSourceFile: unused,
		fetchTreeFiles: unused,
		fetchBlobText: unused,
		repositorySizeBytes: unused,
		fetchWorkflowJobAnnotations: unused,
		streamWorkflowJobLog: () => Stream.die("not used by the webhook route"),
		canReadWorkflowLogs: unused,
		fetchBillingUsage: unused,
		fetchRefusedPushes: unused,
		canReadRuleSuites: unused,
		installationSettingsUrl: () => "",
	}
	const dedupeLayer =
		options?.dedupeLayer ??
		VcsWebhookDedupeService.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer))
	const web = HttpRouter.toWebHandler(
		VcsWebhookRouter.pipe(
			Layer.provide(
				Layer.mergeAll(
					Layer.succeed(VcsProviderRegistry, {
						ids: ["github"],
						resolve: () => Effect.succeed(provider),
					}),
					Layer.succeed(VcsSyncQueue, {
						send: () => Effect.void,
						sendBatch: (jobs) =>
							options?.sendBatch
								? options.sendBatch(jobs)
								: Effect.sync(() => void enqueued.push(jobs)),
					}),
					dedupeLayer,
				),
			),
		),
		{ disableLogger: true },
	)
	const post = (body: BodyInit, headers: Record<string, string>) => {
		// Node needs `duplex` to send a stream body; the Workers `RequestInit` type does not declare it.
		const init: RequestInit & { readonly duplex: "half" } = {
			method: "POST",
			body,
			headers,
			duplex: "half",
		}
		return Effect.promise(() => web.handler(new Request(PATH, init), Context.empty()))
	}
	return { delivered, enqueued, post, dispose: Effect.promise(() => web.dispose()) }
}

describe("VcsWebhookRouter", () => {
	it.live("hands a signed delivery to the provider", () =>
		Effect.gen(function* () {
			const { delivered, post, dispose } = makeHandler()
			const response = yield* post('{"zen":"ok"}', SIGNATURE).pipe(Effect.ensuring(dispose))
			assert.strictEqual(response.status, 202)
			assert.deepStrictEqual(delivered, ['{"zen":"ok"}'])
		}),
	)

	it.live("refuses a delivery without a signature before reading its body", () =>
		Effect.gen(function* () {
			const { delivered, post, dispose } = makeHandler()
			const response = yield* post(unreadableBody(), {}).pipe(Effect.ensuring(dispose))
			assert.strictEqual(response.status, 401)
			assert.deepStrictEqual(delivered, [])
		}),
	)

	it.live("refuses a body over the limit, declared or streamed", () =>
		Effect.gen(function* () {
			const { delivered, post, dispose } = makeHandler()
			const declared = yield* post(unreadableBody(), {
				...SIGNATURE,
				"content-length": String(VCS_WEBHOOK_MAX_BYTES + 1),
			})
			const streamed = yield* post(new Uint8Array(VCS_WEBHOOK_MAX_BYTES + 1), SIGNATURE).pipe(
				Effect.ensuring(dispose),
			)
			assert.strictEqual(declared.status, 413)
			assert.strictEqual(streamed.status, 413)
			assert.deepStrictEqual(delivered, [])
		}),
	)

	it.live("enqueues a verified delivery once and drops replays (including with forged delivery id)", () =>
		Effect.gen(function* () {
			const { enqueued, post, dispose } = makeHandler({ jobs: [SAMPLE_JOB] })
			const body = '{"ref":"feat/test","ref_type":"branch"}'

			yield* Effect.gen(function* () {
				const first = yield* post(body, { ...SIGNATURE, "x-github-delivery": "delivery-1" })
				assert.strictEqual(first.status, 202)
				assert.strictEqual(enqueued.length, 1)

				// Exact replay with the same x-github-delivery header.
				const verbatimReplay = yield* post(body, {
					...SIGNATURE,
					"x-github-delivery": "delivery-1",
				})
				assert.strictEqual(verbatimReplay.status, 200)
				assert.strictEqual(yield* Effect.promise(() => verbatimReplay.text()), "duplicate")
				assert.strictEqual(enqueued.length, 1)

				// Replay of the same signed body with a swapped unsigned x-github-delivery header.
				const forgedHeaderReplay = yield* post(body, {
					...SIGNATURE,
					"x-github-delivery": "delivery-forged",
				})
				assert.strictEqual(forgedHeaderReplay.status, 200)
				assert.strictEqual(enqueued.length, 1)

				// A distinct delivery with a new body and delivery id still succeeds.
				const next = yield* post('{"ref":"feat/other","ref_type":"branch"}', {
					...SIGNATURE,
					"x-github-delivery": "delivery-2",
				})
				assert.strictEqual(next.status, 202)
				assert.strictEqual(enqueued.length, 2)
			}).pipe(Effect.ensuring(dispose))
		}),
	)

	it.live("enqueues once when the same signed body arrives in parallel", () =>
		Effect.gen(function* () {
			const enqueued: Array<ReadonlyArray<VcsSyncJob>> = []
			// A slow enqueue keeps the first delivery in flight while the replays arrive.
			const { post, dispose } = makeHandler({
				jobs: [SAMPLE_JOB],
				sendBatch: (jobs) =>
					Effect.sleep("50 millis").pipe(
						Effect.andThen(Effect.sync(() => void enqueued.push(jobs))),
					),
			})
			const body = '{"ref":"feat/parallel","ref_type":"branch"}'
			const responses = yield* Effect.all(
				[
					post(body, { ...SIGNATURE, "x-github-delivery": "parallel-1" }),
					post(body, { ...SIGNATURE, "x-github-delivery": "parallel-1" }),
					post(body, { ...SIGNATURE, "x-github-delivery": "parallel-forged" }),
				],
				{ concurrency: "unbounded" },
			).pipe(Effect.ensuring(dispose))
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(responses, (response) => response.status),
					Order.Number,
				),
				[200, 200, 202],
			)
			assert.strictEqual(enqueued.length, 1)
		}),
	)

	it.live("stamps audit-event jobs with the delivery's replay keys", () =>
		Effect.gen(function* () {
			const audit: VcsSyncJob = {
				kind: "audit-event",
				provider: "github",
				externalInstallationId: "123",
				event: {
					provider: "github",
					providerEventId: "delivery-audit",
					account: "octo",
					occurredAtMs: 1_700_000_000_000,
					actor: { type: "user", id: "1", name: "octocat" },
					action: "organization.member_added",
					category: "membership",
					outcome: "success",
				},
			}
			const { enqueued, post, dispose } = makeHandler({ jobs: [SAMPLE_JOB, audit] })
			const response = yield* post('{"action":"member_added"}', {
				...SIGNATURE,
				"x-github-delivery": "delivery-audit",
			}).pipe(Effect.ensuring(dispose))
			assert.strictEqual(response.status, 202)
			const [branchJob, auditJob] = enqueued[0] ?? []
			assert.isFalse(branchJob !== undefined && "replayKeys" in branchJob)
			if (auditJob?.kind !== "audit-event") return assert.fail("no audit job enqueued")
			assert.strictEqual(auditJob.replayKeys?.length, 2)
		}),
	)

	it.live("releases the claim when enqueue fails so GitHub redeliver succeeds", () =>
		Effect.gen(function* () {
			let attempts = 0
			const enqueued: Array<ReadonlyArray<VcsSyncJob>> = []
			const { post, dispose } = makeHandler({
				jobs: [SAMPLE_JOB],
				sendBatch: (jobs) => {
					attempts += 1
					return attempts === 1
						? Effect.fail(new VcsQueueError({ message: "queue down" }))
						: Effect.sync(() => void enqueued.push(jobs))
				},
			})
			const body = '{"ref":"feat/retry","ref_type":"branch"}'
			const headers = { ...SIGNATURE, "x-github-delivery": "delivery-retry" }

			yield* Effect.gen(function* () {
				const failed = yield* post(body, headers)
				assert.strictEqual(failed.status, 500)
				assert.strictEqual(enqueued.length, 0)

				// GitHub "Redeliver" reuses the exact same delivery GUID and body.
				const redelivered = yield* post(body, headers)
				assert.strictEqual(redelivered.status, 202)
				assert.strictEqual(enqueued.length, 1)

				// Once enqueued, a subsequent replay is dropped as duplicate.
				const replay = yield* post(body, headers)
				assert.strictEqual(replay.status, 200)
				assert.strictEqual(enqueued.length, 1)
			}).pipe(Effect.ensuring(dispose))
		}),
	)

	it.live("returns 503 without enqueueing when the dedupe store is unavailable", () =>
		Effect.gen(function* () {
			const failedDb = Layer.succeed(Database, {
				execute: () => Effect.fail(new DatabaseError({ message: "db down", cause: undefined })),
			})
			const { enqueued, post, dispose } = makeHandler({
				jobs: [SAMPLE_JOB],
				dedupeLayer: VcsWebhookDedupeService.layer.pipe(Layer.provide(failedDb)),
			})

			const response = yield* post('{"ref":"feat/test"}', {
				...SIGNATURE,
				"x-github-delivery": "delivery-db-down",
			}).pipe(Effect.ensuring(dispose))
			assert.strictEqual(response.status, 503)
			assert.strictEqual(enqueued.length, 0)
		}),
	)
})
