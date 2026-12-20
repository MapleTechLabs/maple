import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { Investigations } from "@maple/db/tables"
import type { InvestigationSubject, InvestigationSubjectSnapshot, OrgId } from "@maple/domain/http"
import type { InvestigationId } from "@maple/primitives"
import { Array as Arr, Effect } from "effect"

/** The caller holds the admission lock and links the new investigation to its flow in this transaction. */
export const insertFlowInvestigation = (
	db: MapleDb,
	{
		orgId,
		investigationId,
		subject,
		snapshot,
		atMs,
	}: {
		readonly orgId: OrgId
		readonly investigationId: InvestigationId
		readonly subject: InvestigationSubject
		readonly snapshot: InvestigationSubjectSnapshot
		readonly atMs: number
	},
) =>
	db.run(
		PG.insertInto(Investigations).values({
			id: investigationId,
			orgId,
			status: "investigating",
			seededBy: "system",
			subjectJson: subject,
			snapshotJson: snapshot,
			incidentKind: null,
			incidentId: null,
			issueId: null,
			startedAt: atMs,
			autonomousTurns: 1,
			createdAt: atMs,
			updatedAt: atMs,
		}),
	)

// Erasure also needs the session of a malformed stored id.
export const investigationSessionId = (orgId: OrgId, id: string) => `${orgId}:inv-${id}`

export const deleteInvestigationSessions = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.deleteFrom(Investigations)
				.where(($) => [$.orgId.eq(orgId)])
				.returning(($) => ({ id: PG.undecoded($.id) })),
		)
		.pipe(Effect.map((rows) => Arr.map(rows, ({ id }) => investigationSessionId(orgId, id))))
