import type * as PG from "@maple-dev/effect-orm/postgres"
import type { VcsRepositoryId } from "@maple/domain/http/vcs"
import type { OrgId } from "@maple/primitives"
import { Effect } from "effect"

type ScanError<Id, E> = new (fields: { scanId: Id; message: string }) => E

/** Both stores lock the org-scoped row before deciding whether it may still settle. */
export const makeScanLifecycle = <Id extends string, Missing, Settled, Persistence>(
	label: string,
	NotFound: ScanError<Id, Missing>,
	NotRunning: ScanError<Id, Settled>,
	PersistenceError: new (fields: { message: string }) => Persistence,
) => ({
	runningRow: <Row extends { readonly status: string }>(rows: ReadonlyArray<Row>, scanId: Id) => {
		const row = rows[0]
		if (row === undefined)
			return Effect.fail(new NotFound({ scanId, message: `${label} scan ${scanId} not found` }))
		if (row.status !== "running")
			return Effect.fail(
				new NotRunning({ scanId, message: `${label} scan ${scanId} already ${row.status}` }),
			)
		return Effect.succeed(row)
	},
	settledRow: <Row>(rows: ReadonlyArray<Row>, scanId: Id) =>
		rows[0] === undefined
			? Effect.fail(new PersistenceError({ message: `${label} scan ${scanId} was not updated` }))
			: Effect.succeed(rows[0]),
})

interface ScanColumns<P> {
	readonly orgId: PG.Expr<OrgId, P>
	readonly repositoryId: PG.Expr<VcsRepositoryId, P>
	readonly startedAt: PG.Expr<number, P>
	readonly status: PG.Expr<"running" | "completed" | "failed", P>
}

interface Repository {
	readonly orgId: OrgId
	readonly repositoryId: VcsRepositoryId
}

export const abandonedScan = <P>(
	$: ScanColumns<P>,
	input: Repository & { readonly startedBefore: number },
) => [
	$.orgId.eq(input.orgId),
	$.repositoryId.eq(input.repositoryId),
	$.status.eq("running"),
	$.startedAt.lt(input.startedBefore),
]

/** A slower scan must not close findings already reconciled by a newer one. */
export const newerCompletedScan = <P>(
	$: ScanColumns<P>,
	scan: Repository & { readonly startedAt: number },
) => [
	$.orgId.eq(scan.orgId),
	$.repositoryId.eq(scan.repositoryId),
	$.status.eq("completed"),
	$.startedAt.gt(scan.startedAt),
]

export const failedScan = (finishedAt: number, error = "The scan stopped before it finished") => ({
	status: "failed" as const,
	error,
	finishedAt,
})
