import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { IssueEscalations } from "@maple/db/tables"
import type { ErrorIssueId, OrgId } from "@maple/primitives"

/** Escalations have no foreign key cascade when archived issues age out. */
export const deleteIssueEscalations = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<ErrorIssueId>) =>
	db.run(PG.deleteFrom(IssueEscalations).where(($) => [$.orgId.eq(orgId), PG.inList($.issueId, ids)]))
