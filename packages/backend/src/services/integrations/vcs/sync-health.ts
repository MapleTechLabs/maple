import {
	VcsInstallationId,
	type VcsInstallStatus,
	VcsRepoPersistenceError,
	VcsRepositoryId,
} from "@maple/domain/http"
import type { MapleDb } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import { VcsInstallations, type VcsInstallationRow, VcsRepositories, Sources } from "@maple/db/tables"
import { Array as Arr, Effect, Number as N } from "effect"
import { type PollOutcome, reportPoll } from "@maple/backend/services/integrations/integration-sources"
import { type VcsPersistence } from "./vcs-persistence"

/** A repository whose last sync failed, with or without a recorded reason. */
const repoFailing = (repo: { readonly syncStatus: string; readonly lastSyncError: string | null }) =>
	repo.syncStatus === "error" || repo.lastSyncError !== null

export const makeSyncHealth = ({ dbExecute }: VcsPersistence) => {
	/** Health reporting is best effort: a failed report never fails the write it follows. */
	const reportBestEffort = (report: Effect.Effect<void, VcsRepoPersistenceError>) =>
		report.pipe(
			Effect.catchTag("@maple/http/errors/VcsRepoPersistenceError", (error) =>
				Effect.logWarning("[VCS] GitHub source poll report failed").pipe(
					Effect.annotateLogs({ error: error.message }),
				),
			),
		)

	// A reactivation reconnects the source at once with its repositories' health: an
	// installation without repositories never settles a sync that would.
	const reportInstallationStatus = (
		installationId: VcsInstallationId,
		status: VcsInstallStatus,
		rows: ReadonlyArray<{ readonly sourceId: VcsInstallationRow["sourceId"] }>,
		now: number,
	) =>
		Effect.forEach(
			rows,
			(row) =>
				reportBestEffort(
					dbExecute((db) =>
						Effect.gen(function* () {
							const outcome: PollOutcome =
								status === "active"
									? yield* installationOutcome(db, installationId)
									: {
											_tag: "Disconnected",
											reason: `The GitHub installation is ${status}`,
										}
							yield* reportPoll(db, row.sourceId, outcome, now)
						}),
					),
				),
			{ discard: true },
		)
	/** An installation's repositories as one poll outcome: Ok, or the first failing one's error. */
	const installationOutcome = Effect.fnUntraced(function* (db: MapleDb, installationId: VcsInstallationId) {
		const repos = yield* db.run(
			PG.from(VcsRepositories)
				.select("fullName", "syncStatus", "lastSyncError")
				.where(($) => [$.installationId.eq(installationId), $.status.eq("active")])
				.orderBy(($) => [[$.fullName, "asc"]]),
		)
		const failing = Arr.filter(repos, repoFailing)
		const resources =
			repos.length >= 2 ? { resources: { total: repos.length, unhealthy: failing.length } } : {}
		const first = failing[0]
		const outcome: PollOutcome =
			first === undefined
				? { _tag: "Ok", ...resources }
				: {
						_tag: "Failed",
						error: `${first.fullName}: ${first.lastSyncError ?? "the last sync failed"}`,
						...resources,
					}
		return outcome
	})

	/**
	 * After a repository's sync settles, reports its installation's repositories on the
	 * installation's source: Ok, or the first failing repository's error.
	 */
	const reportInstallationSync = (repositoryId: VcsRepositoryId, now: number) =>
		reportBestEffort(
			dbExecute((db) =>
				Effect.gen(function* () {
					const [target] = yield* db.run(
						PG.from(VcsRepositories)
							.select("installationId", "syncStatus", "lastSyncError")
							.where(($) => [$.id.eq(repositoryId)])
							.limit(1),
					)
					if (target === undefined) return
					const [installation] = yield* db.run(
						PG.from(VcsInstallations)
							.select("sourceId", "status")
							.where(($) => [$.id.eq(target.installationId)])
							.limit(1),
					)
					// A suspended or removed installation keeps its disconnect until it is reactivated.
					if (installation === undefined || installation.status !== "active") return
					const sourceId = installation.sourceId
					if (sourceId === null) return
					// A healthy installation reported in the last minute: another healthy repo changes nothing,
					// and an installation sync settles every repo in a burst.
					const [source] = yield* db.run(
						PG.from(Sources)
							.select("lastPollAt", "lastPollError")
							.where(($) => [$.id.eq(sourceId)])
							.limit(1),
					)
					if (
						!repoFailing(target) &&
						source !== undefined &&
						source.lastPollError === null &&
						source.lastPollAt !== null &&
						N.subtract(now, source.lastPollAt) < 60_000
					) {
						return
					}
					const outcome = yield* installationOutcome(db, target.installationId)
					yield* reportPoll(db, sourceId, outcome, now)
				}),
			),
		)

	return { reportInstallationStatus, reportInstallationSync }
}
export type SyncHealth = ReturnType<typeof makeSyncHealth>
