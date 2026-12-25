import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertRules, Dashboards, Slos, UptimeMonitors } from "@maple/db/tables"
import { decodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import type { OrgId } from "@maple/primitives"
import { Array as Arr, Effect } from "effect"

/** The kinds that are an object of their own in Maple. Issues and other items link to nothing. */
export const LINKED_KINDS = {
	dashboard: { prefix: PublicIdPrefixes.dashboard, noun: "dashboard" },
	alert: { prefix: PublicIdPrefixes.alertRule, noun: "alert rule" },
	slo: { prefix: PublicIdPrefixes.slo, noun: "SLO" },
	monitor: { prefix: PublicIdPrefixes.uptimeMonitor, noun: "uptime monitor" },
} as const
export type LinkedKind = keyof typeof LINKED_KINDS

export const isLinkedKind = (kind: MigrationItemKind): kind is LinkedKind => kind in LINKED_KINDS

/** The internal id behind a REST id (`dash_…`), or the internal id itself, as MCP tools return it. */
export const internalIdOf = (kind: LinkedKind, id: string): string =>
	decodePublicId(LINKED_KINDS[kind].prefix, id) ?? id

/** Which of these ids are objects of this organization. */
export const existingIds = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	kind: LinkedKind,
	ids: ReadonlyArray<string>,
) {
	if (ids.length === 0) return new Set<string>()
	const rows = yield* findIds(db, orgId, kind, ids)
	return new Set<string>(Arr.map(rows, (row) => row.id))
})

const findIds = (db: MapleDb, orgId: OrgId, kind: LinkedKind, ids: ReadonlyArray<string>) => {
	switch (kind) {
		case "dashboard":
			return db.run(
				PG.from(Dashboards)
					.select(($) => ({ id: PG.undecoded($.id) }))
					.where(($) => [$.orgId.eq(orgId), PG.undecoded($.id).in_(...ids)]),
			)
		case "alert":
			return db.run(
				PG.from(AlertRules)
					.select(($) => ({ id: PG.undecoded($.id) }))
					.where(($) => [$.orgId.eq(orgId), PG.undecoded($.id).in_(...ids)]),
			)
		case "slo":
			return db.run(
				PG.from(Slos)
					.select(($) => ({ id: PG.undecoded($.id) }))
					.where(($) => [$.orgId.eq(orgId), PG.undecoded($.id).in_(...ids)]),
			)
		case "monitor":
			return db.run(
				PG.from(UptimeMonitors)
					.select(($) => ({ id: PG.undecoded($.id) }))
					.where(($) => [$.orgId.eq(orgId), PG.undecoded($.id).in_(...ids)]),
			)
	}
}
