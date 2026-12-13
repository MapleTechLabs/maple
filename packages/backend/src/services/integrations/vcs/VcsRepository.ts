import { type VcsRepoSyncStatus } from "@maple/domain/http"
import { Array as Arr, Context, Effect, Layer } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeVcsPersistence } from "./vcs-persistence"
import { makeSyncHealth } from "./sync-health"
import { makeInstallationStore } from "./installation-store"
import { makeRepositoryStore } from "./repository-store"
import { makeHistoryStore } from "./history-store"
import { makePrReviewStore } from "./pr-review-store"

/** Every sync status: a fresh sync start, or a provider verdict that holds whatever the walk state. */
export const ANY_REPO_SYNC_STATUS: Arr.NonEmptyReadonlyArray<VcsRepoSyncStatus> = [
	"pending",
	"backfilling",
	"ready",
	"error",
]

export class VcsRepository extends Context.Service<VcsRepository>()(
	"@maple/backend/services/vcs/VcsRepository",
	{
		make: Effect.gen(function* () {
			const database = yield* Database

			const persistence = makeVcsPersistence(database)
			const health = makeSyncHealth(persistence)
			return {
				...makeInstallationStore(persistence, health),
				...makeRepositoryStore(persistence, health),
				...makeHistoryStore(persistence),
				...makePrReviewStore(persistence),
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
