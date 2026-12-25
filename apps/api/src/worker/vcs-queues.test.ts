import * as Cloudflare from "@alchemy.run/cloudflare"
import type { Message } from "@cloudflare/workers-types"
import { assert, describe, it } from "@effect/vitest"
import {
	type QueueProducer,
	RepoScanQueueProducer,
	VcsBackfillQueueProducer,
	VcsCiQueueProducer,
	VcsSyncQueueProducer,
} from "@maple/backend-platform/bindings"
import { VcsSyncQueue, vcsQueueFor } from "@maple/backend-vcs/VcsSyncQueue"
import { VcsSyncService, type VcsSyncServiceApi } from "@maple/backend-vcs/VcsSyncService"
import { makeVcsSyncIsolateCaches } from "@maple/backend-vcs/vcs-sync-isolate-caches"
import { type PullRequestEventJob, VcsSyncJob, type WorkflowJobJob } from "@maple/domain/http"
import { Stack } from "alchemy/Stack"
import { Stage } from "alchemy/Stage"
import { Array as Arr, DateTime, Deferred, Effect, Layer, Option, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { offlinePorts } from "../../test/offline-http-ports"
import { processBatch, processPlacedBatch } from "../vcs-sync-runtime"
import { registerQueueConsumers } from "./consumers"
import { handOffVcsSyncBatch, serveVcsSyncBatch } from "./vcs-sync"
import { SELF_BINDING, VCS_SYNC_HOP_SECRET } from "./vcs-sync-dispatch"

const ciJob: WorkflowJobJob = {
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
	conclusion: "success",
	headBranch: "main",
	headSha: null,
	runnerName: null,
	labels: [],
	url: "https://github.com/octo/repo/actions/runs/9001/job/555",
	queuedAtMs: 1_700_000_000_000,
	startedAtMs: 1_700_000_001_000,
	completedAtMs: 1_700_000_060_000,
	steps: [],
}

const pullRequestEvent: PullRequestEventJob = {
	kind: "pull-request-event",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	number: 12,
	action: "opened",
	url: "https://github.com/octo/repo/pull/12",
	title: null,
	body: null,
	authorLogin: null,
	merged: false,
	mergeCommitSha: null,
	mergedAtMs: null,
}

const decodeJob = Schema.decodeUnknownEffect(VcsSyncJob)

/** A sync service that runs `onJob` for each decoded job. */
const serviceOver = (onJob: (job: VcsSyncJob) => Effect.Effect<void>) =>
	Layer.succeed(VcsSyncService, {
		processMessage: (raw) => decodeJob(raw).pipe(Effect.orDie, Effect.flatMap(onJob)),
		recordExhaustedFailure: () => Effect.void,
	} satisfies VcsSyncServiceApi)

const message = (id: string, body: unknown, settled: Array<string>): Message => ({
	id,
	timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
	body,
	attempts: 1,
	ack: () => settled.push(`${id}:ack`),
	retry: () => settled.push(`${id}:retry`),
})

const HOP_ENV = { [VCS_SYNC_HOP_SECRET]: "hop-secret" }

/** The self binding, answering through the real batch route over `service`. */
const selfBinding = (service: Layer.Layer<VcsSyncService>) => ({
	fetch: (input: RequestInfo, init?: RequestInit) =>
		Effect.runPromise(
			serveVcsSyncBatch(HOP_ENV, (messages, placement) =>
				processPlacedBatch(messages, placement).pipe(Effect.provide(service)),
			).pipe(
				Effect.map((response) => HttpServerResponse.toWeb(response)),
				Effect.provideService(
					HttpServerRequest.HttpServerRequest,
					HttpServerRequest.fromWeb(new Request(input, init)),
				),
			),
		),
})

/** The four queues in memory: each holds what the real producer sent to it. */
const memoryQueues = () => {
	const queue = () => {
		const bodies: Array<unknown> = []
		const producer: QueueProducer = {
			sendBatch: (messages) =>
				Effect.sync(() => {
					bodies.push(...Arr.map(messages, (sent) => sent.body))
				}),
		}
		return { bodies, producer }
	}
	const sync = queue()
	const backfill = queue()
	const ci = queue()
	const repoScan = queue()
	return {
		all: [sync.bodies, backfill.bodies, ci.bodies, repoScan.bodies],
		layer: VcsSyncQueue.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					Layer.succeed(VcsSyncQueueProducer, sync.producer),
					Layer.succeed(VcsBackfillQueueProducer, backfill.producer),
					Layer.succeed(VcsCiQueueProducer, ci.producer),
					Layer.succeed(RepoScanQueueProducer, repoScan.producer),
				),
			),
		),
	}
}

/** Runs the Worker's own registration against an in-memory stack and records each consumer. */
const registeredConsumers = Effect.gen(function* () {
	const consumers: Array<{ readonly queue: string; readonly props: Cloudflare.Queues.MessagesProps }> = []
	const planTime = Layer.mergeAll(
		Layer.succeed(Cloudflare.Queues.EventSource, (queue, props) =>
			Effect.sync(() => {
				consumers.push({ queue: queue.LogicalId, props })
			}),
		),
		Layer.succeed(Cloudflare.Providers, {
			kind: "ProviderCollection",
			get: () => undefined,
			providers: {},
		}),
		Layer.succeed(Stack, { name: "test", stage: "prd", resources: {}, bindings: {}, actions: {} }),
		Layer.succeed(Stage, "prd"),
	)
	const caches = yield* makeVcsSyncIsolateCaches
	yield* registerQueueConsumers(offlinePorts, {}, caches).pipe(Effect.provide(planTime))
	return consumers
})

describe("CI jobs and webhooks on separate queues", () => {
	it.effect("registers one consumer on the queue CI jobs are sent to, set up like the webhooks'", () =>
		Effect.gen(function* () {
			const consumers = yield* registeredConsumers
			const settingsOn = (job: VcsSyncJob) => {
				const own = Arr.filter(consumers, ({ queue }) => queue === vcsQueueFor(job))
				return Arr.map(own, ({ props }) => props)
			}
			const ci = settingsOn(ciJob)
			assert.strictEqual(ci.length, 1)
			assert.deepStrictEqual(ci, settingsOn(pullRequestEvent))
		}),
	)

	it.live("processes a pull request event while a CI job's log copy is still running", () =>
		Effect.gen(function* () {
			const queues = memoryQueues()
			yield* Effect.gen(function* () {
				const queue = yield* VcsSyncQueue
				yield* queue.send(ciJob)
				yield* queue.send(pullRequestEvent)
			}).pipe(Effect.provide(queues.layer))

			const copying = yield* Deferred.make<void>()
			const processed = yield* Deferred.make<void>()
			const service = serviceOver((job) =>
				job.kind === "workflow-job"
					? Deferred.succeed(copying, undefined).pipe(Effect.andThen(Effect.never))
					: Effect.asVoid(Deferred.succeed(processed, undefined)),
			)
			// One batch per queue at a time, each run in order, as the consumers do.
			yield* Effect.forEach(
				queues.all,
				(bodies, index) =>
					processBatch({
						messages: Arr.map(bodies, (body, at) => message(`${index}-${at}`, body, [])),
					}).pipe(Effect.provide(service), Effect.forkScoped),
				{ discard: true },
			)

			yield* Deferred.await(copying)
			const outcome = yield* Deferred.await(processed).pipe(Effect.timeoutOption("2 seconds"))
			assert.isTrue(Option.isSome(outcome), "the pull request event waited behind the CI job")
		}).pipe(Effect.scoped),
	)

	// Jobs queued by the version before the split are still in the webhook queue after a deploy.
	it.effect("still accepts a CI job on the webhook queue's consumer, placed or inline", () =>
		Effect.gen(function* () {
			const encoded = Arr.map([ciJob, pullRequestEvent], (job) => Schema.encodeSync(VcsSyncJob)(job))
			const seen: Array<string> = []
			const service = serviceOver((job) => Effect.sync(() => void seen.push(job.kind)))
			const settled: Array<string> = []
			const batch = Arr.map(encoded, (body, at) => message(String(at), body, settled))

			const env = { ...HOP_ENV, [SELF_BINDING]: selfBinding(service) }
			const handOff = yield* handOffVcsSyncBatch(env, batch)
			assert.deepStrictEqual(handOff, { run: "placed" })
			yield* processBatch({ messages: batch }).pipe(Effect.provide(service))

			assert.deepStrictEqual(settled, ["0:ack", "1:ack", "0:ack", "1:ack"])
			assert.deepStrictEqual(seen, [
				"workflow-job",
				"pull-request-event",
				"workflow-job",
				"pull-request-event",
			])
		}),
	)
})
