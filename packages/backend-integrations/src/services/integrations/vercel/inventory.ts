import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { VercelConnections, VercelProjects, VercelDeployments } from "@maple/db/tables"
import type { IntegrationsPersistenceError, OrgId } from "@maple/domain/http"
import { Array as Arr, Effect } from "effect"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { VercelDeploymentInfo, VercelProjectListing } from "./api"

/** Kept per project twice over: of every target, and of production alone. */
const DEPLOYMENTS_KEPT_PER_PROJECT = 50

/** One entry per id; listings that page by time can repeat an item at a page edge. */
const uniqueById = <A extends { readonly id: string }>(items: ReadonlyArray<A>) => [
	...new Map(Arr.map(items, (item) => [item.id, item])).values(),
]

/** Connection setup and polling must use the same team check before writing inventory. */
export const makeVercelInventory = (
	dbExecute: ReturnType<typeof makeDbExecute<IntegrationsPersistenceError>>,
) => {
	/**
	 * Runs `write` only while the org is connected to `teamId`. The share lock makes a concurrent
	 * disconnect wait for it, and a disconnect that ran first leaves nothing to lock.
	 */
	const whileConnected = <A, E, R>(
		orgId: OrgId,
		teamId: string,
		write: (db: MapleDb, connectionId: string) => Effect.Effect<A, E, R>,
	) =>
		dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const [row] = yield* db.run(
						PG.from(VercelConnections)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.teamId.eq(teamId)])
							.limit(1)
							.forShare(),
					)
					if (row === undefined) return false
					yield* write(db, row.id)
					return true
				}),
			),
		)

	/**
	 * Upserts the discovered projects. Deletes the ones (and their deployments) that are gone,
	 * but only from a complete listing: a capped one never saw the projects past the cap.
	 */
	const storeProjects = Effect.fn("VercelIntegrationService.storeProjects")(function* (
		orgId: OrgId,
		teamId: string,
		listing: VercelProjectListing,
		now: number,
	) {
		const projects = uniqueById(listing.projects)
		yield* Effect.annotateCurrentSpan("maple.vercel.projects", projects.length)
		return yield* whileConnected(orgId, teamId, (db, connectionId) =>
			Effect.gen(function* () {
				if (projects.length > 0) {
					yield* db.run(
						PG.insertInto(VercelProjects)
							.values(
								Arr.map(projects, (project) => ({
									id: randomUUID(),
									orgId,
									connectionId,
									projectId: project.id,
									name: project.name,
									framework: project.framework,
									productionDeploymentId: project.productionDeploymentId,
									createdAt: now,
									updatedAt: now,
								})),
							)
							.onConflictDoUpdate({
								target: ["orgId", "projectId"],
								set: (_, excluded) => ({
									connectionId: excluded.connectionId,
									name: excluded.name,
									framework: excluded.framework,
									productionDeploymentId: excluded.productionDeploymentId,
									updatedAt: excluded.updatedAt,
								}),
							}),
					)
				}
				if (!listing.complete) return
				const seen = Arr.map(projects, (project) => project.id)
				yield* db.run(
					PG.deleteFrom(VercelProjects).where(($) => [
						$.orgId.eq(orgId),
						$.projectId.notIn(...seen),
					]),
				)
				yield* db.run(
					PG.deleteFrom(VercelDeployments).where(($) => [
						$.orgId.eq(orgId),
						$.projectId.notIn(...seen),
					]),
				)
			}),
		)
	})

	/**
	 * Upserts deployments, then keeps the newest {@link DEPLOYMENTS_KEPT_PER_PROJECT} per project, as
	 * many production ones, and the current production deployment however old it is.
	 */
	const storeDeployments = Effect.fn("VercelIntegrationService.storeDeployments")(function* (
		orgId: OrgId,
		teamId: string,
		listed: ReadonlyArray<VercelDeploymentInfo>,
		now: number,
	) {
		const deployments = uniqueById(listed)
		if (deployments.length === 0) return
		yield* whileConnected(orgId, teamId, (db, connectionId) =>
			Effect.gen(function* () {
				yield* db.run(
					PG.insertInto(VercelDeployments)
						.values(
							Arr.map(deployments, (d) => ({
								id: randomUUID(),
								orgId,
								connectionId,
								projectId: d.projectId,
								deploymentId: d.id,
								url: d.url,
								target: d.target,
								state: d.state,
								branch: d.branch,
								commitSha: d.commitSha,
								commitMessage: d.commitMessage,
								creator: d.creator,
								errorCode: d.errorCode,
								errorMessage: d.errorMessage,
								createdAtVercel: d.createdAt,
								buildingAt: d.buildingAt,
								readyAt: d.readyAt,
								inspectorUrl: d.inspectorUrl,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: ["orgId", "deploymentId"],
							set: (_, excluded) => ({
								connectionId: excluded.connectionId,
								projectId: excluded.projectId,
								url: excluded.url,
								target: excluded.target,
								state: excluded.state,
								errorCode: excluded.errorCode,
								errorMessage: excluded.errorMessage,
								buildingAt: excluded.buildingAt,
								readyAt: excluded.readyAt,
								inspectorUrl: excluded.inspectorUrl,
								updatedAt: excluded.updatedAt,
							}),
						}),
				)
				const touched = [...new Set(Arr.map(deployments, (d) => d.projectId))]
				const rows = yield* db.run(
					PG.from(VercelDeployments)
						.select("id", "projectId", "deploymentId", "target")
						.where(($) => [$.orgId.eq(orgId), $.projectId.in_(...touched)])
						.orderBy(($) => [[$.createdAtVercel, "desc"]]),
				)
				const projects = yield* db.run(
					PG.from(VercelProjects)
						.select("productionDeploymentId")
						.where(($) => [$.orgId.eq(orgId), $.projectId.in_(...touched)]),
				)
				const kept = new Set([
					...Arr.map(projects, (project) => project.productionDeploymentId),
					...Arr.flatMap(touched, (projectId) => {
						const own = Arr.filter(rows, (row) => row.projectId === projectId)
						const production = Arr.filter(own, (row) => row.target === "production")
						return Arr.map(
							[
								...Arr.take(own, DEPLOYMENTS_KEPT_PER_PROJECT),
								...Arr.take(production, DEPLOYMENTS_KEPT_PER_PROJECT),
							],
							(row) => row.deploymentId,
						)
					}),
				])
				const stale = Arr.map(
					Arr.filter(rows, (row) => !kept.has(row.deploymentId)),
					(row) => row.id,
				)
				if (stale.length > 0) {
					yield* db.run(
						PG.deleteFrom(VercelDeployments).where(($) => [
							$.orgId.eq(orgId),
							$.id.in_(...stale),
						]),
					)
				}
			}),
		)
	})

	return { storeProjects, storeDeployments }
}
