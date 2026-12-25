import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { OnboardingAgentRuns } from "@maple/db/tables"
import type { ApiKeyId, OrgId } from "@maple/primitives"
import { Effect } from "effect"

/** Bind only a live, unclaimed handoff in the same transaction that mints its key. False when there is none. */
export const bindHandoffKey = (
	db: MapleDb,
	orgId: OrgId,
	handoffCodeHash: string,
	apiKeyId: ApiKeyId,
	now: number,
) =>
	Effect.map(
		db.run(
			PG.update(OnboardingAgentRuns)
				.set({ apiKeyId })
				.where(($) => [
					$.orgId.eq(orgId),
					$.handoffCodeHash.eq(handoffCodeHash),
					$.apiKeyId.isNull(),
					$.status.neq("completed"),
					$.status.neq("failed"),
					$.status.neq("expired"),
					$.expiresAt.gt(now),
				])
				.returning("id"),
		),
		(bound) => bound.length === 1,
	)
