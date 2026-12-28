import { assert, describe, it } from "@effect/vitest"

import { VcsQueueError, type VcsSyncJob } from "@maple/domain/http"
import {
	type QueueProducer,
	QueueSendError,
	RepoScanQueueProducer,
	VcsBackfillQueueProducer,
	VcsCiQueueProducer,
	VcsSyncQueueProducer,
} from "@maple/backend-platform/bindings"
import { ApiClusterWake } from "@maple/backend-platform/cluster-wake"
import { Effect, Exit, Fiber, Layer, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	REPO_SCAN_QUEUE,
	VCS_BACKFILL_QUEUE,
	VCS_CI_QUEUE,
	VCS_SYNC_QUEUE,
	type VcsQueueName,
	vcsQueueFor,
	VcsSyncQueue,
} from "@maple/backend-vcs/VcsSyncQueue"
import { findError } from "./harness"

type CapturedMessage = { readonly body: unknown; readonly delaySeconds?: number }

const kindOf = (body: unknown): string | undefined =>
	typeof body === "object" && body !== null && "kind" in body && typeof body.kind === "string"
		? body.kind
		: undefined

// Fake producers for every queue that capture each chunk passed to `sendBatch`, and which queue
// it went to. `reject` makes every call fail so the VcsQueueError path can be exercised.
const fakeQueueEnv = (opts?: { reject?: boolean; failFirst?: number }) => {
	let calls = 0
	const chunks: CapturedMessage[][] = []
	const sentTo: Array<{ readonly queue: VcsQueueName; readonly kinds: ReadonlyArray<string | undefined> }> =
		[]
	const producer = (queue: VcsQueueName): QueueProducer => ({
		sendBatch: (messages) =>
			Effect.suspend(() => {
				calls += 1
				if (opts?.reject || calls <= (opts?.failFirst ?? 0)) {
					return Effect.fail(
						new QueueSendError({ message: "simulated queue outage", cause: undefined }),
					)
				}
				chunks.push([...messages])
				sentTo.push({ queue, kinds: Arr.map(messages, (m) => kindOf(m.body)) })
				return Effect.void
			}),
	})
	const layer = Layer.mergeAll(
		Layer.succeed(VcsSyncQueueProducer, producer(VCS_SYNC_QUEUE)),
		Layer.succeed(VcsBackfillQueueProducer, producer(VCS_BACKFILL_QUEUE)),
		Layer.succeed(VcsCiQueueProducer, producer(VCS_CI_QUEUE)),
		Layer.succeed(RepoScanQueueProducer, producer(REPO_SCAN_QUEUE)),
	)
	return { layer, chunks, sentTo, calls: () => calls }
}

const installSyncJob = (i: number): Extract<VcsSyncJob, { readonly kind: "installation-sync" }> => ({
	kind: "installation-sync",
	provider: "github",
	externalInstallationId: String(i),
	reason: "scheduled",
})

// A push job whose single commit message is `messageBytes` long, so each encoded
// message size is controllable for the byte-bound chunk-split tests.
const pushJob = (i: number, messageBytes: number): VcsSyncJob => ({
	kind: "push",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: String(i),
	branch: "main",
	commits: [
		{
			sha: Str.repeat(40)("a"),
			message: Str.repeat(messageBytes)("x"),
			authorName: null,
			authorEmail: null,
			authorLogin: null,
			authorAvatarUrl: null,
			authoredAt: null,
			committedAt: 1,
			htmlUrl: `https://github.com/octo/repo/commit/${Str.repeat(40)("a")}`,
		},
	],
})

const provideQueue = (
	layer: Layer.Layer<
		VcsSyncQueueProducer | VcsBackfillQueueProducer | VcsCiQueueProducer | RepoScanQueueProducer
	>,
) => Effect.provide(VcsSyncQueue.layer.pipe(Layer.provide(layer)))

// Keyed by kind, so a new kind does not compile until someone picks its queue.
const QUEUE_BY_KIND = {
	"installation-sync": VCS_SYNC_QUEUE,
	push: VCS_SYNC_QUEUE,
	"branch-event": VCS_SYNC_QUEUE,
	"pull-request-event": VCS_SYNC_QUEUE,
	"pull-request-comment": VCS_SYNC_QUEUE,
	"pull-request-checklist": VCS_SYNC_QUEUE,
	"pull-request-ci-approved": VCS_SYNC_QUEUE,
	"audit-event": VCS_SYNC_QUEUE,
	"rule-suite-scan": VCS_SYNC_QUEUE,
	"sync-branches": VCS_BACKFILL_QUEUE,
	"sync-commits": VCS_BACKFILL_QUEUE,
	"dependency-scan": VCS_BACKFILL_QUEUE,
	"workflow-run": VCS_CI_QUEUE,
	"workflow-job": VCS_CI_QUEUE,
	"repo-scan": REPO_SCAN_QUEUE,
} satisfies Record<VcsSyncJob["kind"], VcsQueueName>

const workflowRunJob: VcsSyncJob = {
	kind: "workflow-run",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	runId: "9001",
	runAttempt: 1,
	runNumber: 3,
	workflowName: "CI",
	workflowPath: null,
	triggerEvent: "push",
	conclusion: "success",
	headBranch: "main",
	headSha: null,
	actorLogin: null,
	pullRequestNumbers: [],
	url: "https://github.com/octo/repo/actions/runs/9001",
	startedAtMs: 1_700_000_000_000,
	completedAtMs: 1_700_000_060_000,
}

// The incident behind the split: a scheduled sync's fan-out held webhook jobs back for 15 minutes.
describe("VcsSyncQueue routing", () => {
	it("gives every job kind its queue", () => {
		const routed = Rec.map(QUEUE_BY_KIND, (_, kind) => vcsQueueFor({ kind }))
		assert.deepStrictEqual(routed, QUEUE_BY_KIND)
		assert.strictEqual(vcsQueueFor(installSyncJob(1)), VCS_BACKFILL_QUEUE)
		assert.strictEqual(vcsQueueFor({ kind: "from-a-newer-version" }), VCS_SYNC_QUEUE)
	})

	it.effect("sends CI jobs to their own queue, apart from the webhooks in the same batch", () => {
		const { layer, sentTo } = fakeQueueEnv()
		return Effect.gen(function* () {
			const queue = yield* VcsSyncQueue
			yield* queue.sendBatch([workflowRunJob, pushJob(1, 10)])
			yield* queue.send(workflowRunJob)
			assert.deepStrictEqual(sentTo, [
				{ queue: VCS_SYNC_QUEUE, kinds: ["push"] },
				{ queue: VCS_CI_QUEUE, kinds: ["workflow-run"] },
				{ queue: VCS_CI_QUEUE, kinds: ["workflow-run"] },
			])
		}).pipe(provideQueue(layer))
	})

	it.effect("keeps webhook deltas off the queue the bulk refreshes use", () => {
		const { layer, sentTo } = fakeQueueEnv()
		const connectSync: VcsSyncJob = { ...installSyncJob(9), reason: "created" }
		const scan: VcsSyncJob = {
			kind: "dependency-scan",
			provider: "github",
			externalInstallationId: "42",
			externalRepoId: "7",
			trigger: "schedule",
		}
		const repoScan: VcsSyncJob = {
			kind: "repo-scan",
			provider: "github",
			externalInstallationId: "42",
			externalRepoId: "7",
			trigger: "schedule",
		}
		return Effect.gen(function* () {
			const queue = yield* VcsSyncQueue
			yield* queue.sendBatch([installSyncJob(1), pushJob(1, 10), scan, connectSync])
			yield* queue.send(scan)
			yield* queue.send(repoScan)
			yield* queue.send(pushJob(2, 10))
			const kindsOn = (name: VcsQueueName) => {
				const sent = Arr.filter(sentTo, (s) => s.queue === name)
				return Arr.flatMap(sent, (s) => s.kinds)
			}
			assert.deepStrictEqual(kindsOn(VCS_SYNC_QUEUE), ["push", "installation-sync", "push"])
			assert.deepStrictEqual(kindsOn(VCS_BACKFILL_QUEUE), [
				"installation-sync",
				"dependency-scan",
				"dependency-scan",
			])
			// A scan runs for minutes: its own queue, whose consumer takes one per invocation.
			assert.deepStrictEqual(kindsOn(REPO_SCAN_QUEUE), ["repo-scan"])
		}).pipe(provideQueue(layer))
	})
})

// The cluster has no limit across repositories; on 2026-12-21 a scheduled sync ran over 1,600 jobs at
// once there. Only the queue's consumer caps them.
describe("VcsSyncQueue backfill cap", () => {
	it.effect("sends backfills to the queue when the cluster is available, delays included", () => {
		const { layer, chunks, sentTo } = fakeQueueEnv()
		const triggered: Array<string> = []
		const cluster = Layer.succeed(ApiClusterWake, {
			trigger: (trigger) =>
				Effect.sync(() => {
					triggered.push(trigger._tag)
					return true
				}),
		})
		const branches: VcsSyncJob = {
			kind: "sync-branches",
			provider: "github",
			externalInstallationId: "42",
			externalRepoId: "7",
			owner: "octo",
			name: "repo",
		}
		return Effect.gen(function* () {
			const queue = yield* VcsSyncQueue
			yield* queue.sendBatch([branches, installSyncJob(1)])
			yield* queue.send(branches, { delaySeconds: 90 })
			assert.deepStrictEqual(triggered, [])
			assert.deepStrictEqual(sentTo, [
				{ queue: VCS_BACKFILL_QUEUE, kinds: ["sync-branches", "installation-sync"] },
				{ queue: VCS_BACKFILL_QUEUE, kinds: ["sync-branches"] },
			])
			assert.strictEqual(chunks[1]?.[0]?.delaySeconds, 90)
		}).pipe(Effect.provide(VcsSyncQueue.layer.pipe(Layer.provide(layer), Layer.provideMerge(cluster))))
	})
})

describe("VcsSyncQueue error paths", () => {
	it.effect(
		"sends again after a passing queue error, without repeating the chunks that went through",
		() => {
			const { layer, sentTo } = fakeQueueEnv({ failFirst: 1 })
			return Effect.gen(function* () {
				const queue = yield* VcsSyncQueue
				const sending = yield* Effect.forkChild(queue.sendBatch([pushJob(1, 10), workflowRunJob]))
				yield* TestClock.adjust("5 seconds")
				yield* Fiber.join(sending)
				assert.deepStrictEqual(sentTo, [
					{ queue: VCS_SYNC_QUEUE, kinds: ["push"] },
					{ queue: VCS_CI_QUEUE, kinds: ["workflow-run"] },
				])
			}).pipe(provideQueue(layer))
		},
	)

	it.effect("retries a single send too", () => {
		const { layer, sentTo } = fakeQueueEnv({ failFirst: 2 })
		return Effect.gen(function* () {
			const queue = yield* VcsSyncQueue
			const sending = yield* Effect.forkChild(queue.send(workflowRunJob))
			yield* TestClock.adjust("5 seconds")
			yield* Fiber.join(sending)
			assert.deepStrictEqual(sentTo, [{ queue: VCS_CI_QUEUE, kinds: ["workflow-run"] }])
		}).pipe(provideQueue(layer))
	})

	it.effect("maps a queue.sendBatch rejection to VcsQueueError", () => {
		const { layer, calls } = fakeQueueEnv({ reject: true })
		return Effect.gen(function* () {
			const queue = yield* VcsSyncQueue
			const sending = yield* Effect.forkChild(Effect.exit(queue.sendBatch([installSyncJob(1)])))
			yield* TestClock.adjust("5 seconds")
			const exit = yield* Fiber.join(sending)
			assert.strictEqual(calls(), 3)
			assert.ok(Exit.isFailure(exit), "sendBatch surfaces the rejection")
			const error = findError(exit)
			assert.ok(Schema.is(VcsQueueError)(error))
			assert.match(error.message, /simulated queue outage/)
		}).pipe(provideQueue(layer))
	})
})
