import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { PrReviewReplies, PrReviews } from "@maple/db/tables"
import { prReplySessionId, prReviewSessionId } from "@maple/domain/chat-session"
import type { OrgId } from "@maple/primitives"
import { Array as Arr, Effect } from "effect"

// Keep the stored id undecoded so a malformed id cannot prevent org erasure.
export const deleteReviewSessions = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.deleteFrom(PrReviews)
				.where(($) => [$.orgId.eq(orgId)])
				.returning(($) => ({ id: PG.undecoded($.id) })),
		)
		.pipe(Effect.map((rows) => Arr.map(rows, ({ id }) => prReviewSessionId(orgId, id))))

export const deleteReplySessions = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.deleteFrom(PrReviewReplies)
				.where(($) => [$.orgId.eq(orgId)])
				.returning(($) => ({ id: PG.undecoded($.id) })),
		)
		.pipe(Effect.map((rows) => Arr.map(rows, ({ id }) => prReplySessionId(orgId, id))))
