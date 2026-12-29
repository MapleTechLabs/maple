import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { UptimeMonitors } from "@maple/db/tables"
import type { OrgId } from "@maple/domain/http"
import { Array as Arr, Effect, Order } from "effect"

/** Deletes a deleted org's monitors, states and daily counts with them; answers their ids in order. */
export const removeOrgMonitors = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.deleteFrom(UptimeMonitors)
				.where(($) => [$.orgId.eq(orgId)])
				.returning(($) => ({ id: PG.undecoded($.id) })),
		)
		.pipe(
			Effect.map((removed) =>
				Arr.sort(
					Arr.map(removed, (row) => row.id),
					Order.String,
				),
			),
		)
