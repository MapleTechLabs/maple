/** The reviews started per repository and UTC day, which the daily review limit is asked against. */
import type { OrgId, VcsRepositoryId } from "@maple/domain/http"
import type { MapleDb } from "@maple/db/client"
import { VcsRepositoryPrActivity } from "@maple/db/tables"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Effect } from "effect"

export const reviewsStartedOn = (db: MapleDb, repositoryId: VcsRepositoryId, day: number) =>
	db
		.run(
			PG.from(VcsRepositoryPrActivity)
				.select("reviewsStarted")
				.where(($) => [$.repositoryId.eq(repositoryId), $.day.eq(day)]),
		)
		.pipe(Effect.map(([row]) => row?.reviewsStarted ?? 0))

export const countReviewStarted = (db: MapleDb, orgId: OrgId, repositoryId: VcsRepositoryId, day: number) =>
	db.run(
		PG.insertInto(VcsRepositoryPrActivity)
			.values({ orgId, repositoryId, day, reviewsStarted: 1 })
			.onConflictDoUpdate({
				target: ["repositoryId", "day"],
				set: ($) => ({ reviewsStarted: $.reviewsStarted.add(1) }),
			}),
	)

/** Takes back a start whose turn never ran. */
export const uncountReviewStarted = (db: MapleDb, repositoryId: VcsRepositoryId, day: number) =>
	db.run(
		PG.update(VcsRepositoryPrActivity)
			.set(($) => ({ reviewsStarted: $.reviewsStarted.sub(1) }))
			.where(($) => [$.repositoryId.eq(repositoryId), $.day.eq(day), $.reviewsStarted.gt(0)]),
	)
