import { afterEach, assert, it } from "@effect/vitest"
import { VcsQueueError, type OrgId, type VcsSyncJob } from "@maple/domain/http"
import { Effect, Exit, Layer, Schema, Array as Arr } from "effect"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { VcsScheduledSyncService } from "@maple/backend/services/integrations/vcs/VcsScheduledSyncService"
import {
	asOrgId,
	asUserId,
	expectSome,
	findError,
	recordingQueueLayer,
	testRepoLayer,
	type VcsRepo,
} from "./harness"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

// Wire VcsScheduledSyncService over an in-memory PGlite (real repo) and a
// recording VcsSyncQueue that captures every enqueued job. When `failQueue` is
// set, `sendBatch` fails with a VcsQueueError instead, to exercise propagation.
const schedulerLayer = (testDb: TestDb, sent: Array<VcsSyncJob>, opts?: { readonly failQueue?: boolean }) => {
	const data = testRepoLayer(testDb)
	const queue = recordingQueueLayer(
		sent,
		opts?.failQueue ? { failBatch: () => new VcsQueueError({ message: "simulated queue outage" }) } : {},
	)
	const service = Layer.effect(VcsScheduledSyncService, VcsScheduledSyncService.make).pipe(
		Layer.provide(Layer.mergeAll(data, queue)),
	)
	return Layer.mergeAll(service, data)
}

const seedInstallation = (repo: VcsRepo, orgId: OrgId, externalInstallationId: string) =>
	Effect.gen(function* () {
		yield* repo.upsertInstallation({
			orgId,
			provider: "github",
			externalInstallationId,
			accountLogin: `octo-${externalInstallationId}`,
			accountType: "organization",
			externalAccountId: `acct-${externalInstallationId}`,
			accountAvatarUrl: null,
			repositorySelection: "all",
			installedByUserId: asUserId("user_1"),
		})
		return expectSome(yield* repo.resolveInstallation("github", externalInstallationId))
	})

it.effect("VcsScheduledSyncService.runScheduledSync", () =>
	Effect.gen(function* () {
		{
			// enqueues one scheduled installation-sync per installation across orgs
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			yield* Effect.gen(function* () {
				const svc = yield* VcsScheduledSyncService
				const repo = yield* VcsRepository
				yield* seedInstallation(repo, asOrgId("org_a"), "1")
				yield* seedInstallation(repo, asOrgId("org_b"), "2")

				const result = yield* svc.runScheduledSync

				assert.strictEqual(result.installationsTotal, 2)
				assert.strictEqual(result.enqueued, 2)
				assert.strictEqual(result.skipped, 0)
				assert.strictEqual(sent.length, 2)
				assert.ok(
					Arr.every(sent, (j) => j.kind === "installation-sync" && j.reason === "scheduled"),
					"every job is a scheduled installation-sync",
				)
				assert.deepStrictEqual(Arr.map(sent, (j) => j.externalInstallationId).sort(), ["1", "2"])
			}).pipe(Effect.provide(schedulerLayer(testDb, sent)))
		}
		{
			// propagates a queue failure as VcsQueueError
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			yield* Effect.gen(function* () {
				const svc = yield* VcsScheduledSyncService
				const repo = yield* VcsRepository
				yield* seedInstallation(repo, asOrgId("org_a"), "1")
				const exit = yield* Effect.exit(svc.runScheduledSync)
				assert.ok(Exit.isFailure(exit), "the tick surfaces the queue failure")
				assert.ok(Schema.is(VcsQueueError)(findError(exit)))
			}).pipe(Effect.provide(schedulerLayer(testDb, sent, { failQueue: true })))
		}
	}),
)
