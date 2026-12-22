import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertIncidents,
	StatusPageComponents,
	StatusPageIncidentComponents,
	StatusPageIncidents,
	StatusPageIncidentUpdates,
	StatusPages,
	UptimeMonitors,
} from "@maple/db/tables"
import {
	AlertIncidentId,
	AlertRuleId,
	OrgId,
	type StatusPageAutoIncidents,
	type StatusPageComponentId,
	type StatusPageId,
	StatusPageIncidentId,
	StatusPageIncidentUpdateId,
} from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import { Number as Num, Effect, Schema, Array as Arr } from "effect"
import { bumpPage } from "./outbox"

// Status page incidents opened and resolved by an uptime monitor's alert incident, on every
// page that opted in (`auto_incidents`) and shows a component on that monitor.

export interface OpenForAlertIncidentInput {
	readonly orgId: OrgId
	readonly ruleId: AlertRuleId
	readonly alertIncidentId: AlertIncidentId
	readonly at: number
}

export interface ResolveForAlertIncidentInput {
	readonly orgId: OrgId
	readonly alertIncidentId: AlertIncidentId
	readonly at: number
	/** A check read well again. False for a resolve by hand, an edited rule or an ended flow. */
	readonly recovered: boolean
}

interface PageComponents {
	readonly pageId: StatusPageId
	readonly publish: boolean
	readonly components: ReadonlyArray<{ readonly id: StatusPageComponentId; readonly name: string }>
}

const groupByPage = (
	rows: ReadonlyArray<{
		readonly pageId: StatusPageId
		readonly autoIncidents: StatusPageAutoIncidents
		readonly componentId: StatusPageComponentId
		readonly componentName: string
	}>,
): ReadonlyArray<PageComponents> =>
	Arr.map([...new Set(Arr.map(rows, (row) => row.pageId))], (pageId) => {
		const forPage = Arr.filter(rows, (row) => row.pageId === pageId)
		return {
			pageId,
			publish: forPage[0]?.autoIncidents === "publish",
			components: Arr.map(forPage, (row) => ({ id: row.componentId, name: row.componentName })),
		}
	})

/** Opens a status page incident per opted-in page showing the rule's monitor; run inside a transaction. */
export const openForAlertIncident = (db: MapleDb, input: OpenForAlertIncidentInput) =>
	Effect.gen(function* () {
		const rows = yield* db.run(
			PG.from(StatusPageComponents, "c")
				.innerJoin(UptimeMonitors, "m", (c, m) => c.monitorId.eq(m.id).and(c.orgId.eq(m.orgId)))
				.innerJoin(StatusPages, "p", (c, p) => c.pageId.eq(p.id).and(c.orgId.eq(p.orgId)))
				.select(($) => ({
					pageId: $.pageId,
					autoIncidents: $.p.autoIncidents,
					componentId: $.id,
					componentName: $.name,
					position: $.position,
				}))
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.m.alertRuleId.eq(input.ruleId),
					$.p.autoIncidents.neq("off"),
				])
				.orderBy(["position", "asc"], ["componentId", "asc"]),
		)
		if (rows.length === 0) return 0
		const pages = groupByPage(rows)
		// Two ticks opening the same alert incident would both miss `existing`; this serializes them.
		yield* db.execute(
			Orm.sql`select pg_advisory_xact_lock(hashtext(${input.alertIncidentId}), hashtext('status_page_auto_incident'))`,
		)
		const existing = yield* db.run(
			PG.from(StatusPageIncidents)
				.select(($) => ({ pageId: $.pageId }))
				.where(($) => [$.orgId.eq(input.orgId), $.alertIncidentId.eq(input.alertIncidentId)]),
		)
		const toOpen = Arr.filter(pages, (page) => !Arr.some(existing, (row) => row.pageId === page.pageId))
		yield* Effect.forEach(
			toOpen,
			(page) =>
				Effect.gen(function* () {
					const id = StatusPageIncidentId.make(randomUUID())
					const name = page.components[0]?.name ?? "A service"
					yield* db.run(
						PG.insertInto(StatusPageIncidents).values({
							id,
							orgId: input.orgId,
							pageId: page.pageId,
							kind: "incident",
							title: `${name} is down`,
							impact: "major",
							status: "investigating",
							published: page.publish,
							alertIncidentId: input.alertIncidentId,
							scheduledStart: null,
							scheduledEnd: null,
							startedAt: input.at,
							resolvedAt: null,
							createdBy: null,
							createdAt: input.at,
							updatedAt: input.at,
						}),
					)
					yield* db.run(
						PG.insertInto(StatusPageIncidentComponents)
							.values(
								Arr.map(page.components, (component) => ({
									incidentId: id,
									componentId: component.id,
									orgId: input.orgId,
								})),
							)
							.onConflictDoNothing(),
					)
					yield* db.run(
						PG.insertInto(StatusPageIncidentUpdates).values({
							id: StatusPageIncidentUpdateId.make(randomUUID()),
							orgId: input.orgId,
							incidentId: id,
							status: "investigating",
							body: `Automated checks for ${name} are failing. We are investigating.`,
							source: "auto",
							createdBy: null,
							overlayEntryId: null,
							createdAt: input.at,
						}),
					)
					yield* bumpPage(db, input.orgId, page.pageId)
				}),
			{ discard: true },
		)
		return toOpen.length
	})

export interface OpenForFlowComponentInput {
	readonly orgId: OrgId
	readonly alertIncidentId: AlertIncidentId
	readonly pageId: StatusPageId
	readonly componentId: StatusPageComponentId
	readonly status: "degraded" | "down"
	readonly at: number
}

/**
 * An alert flow's status page node: one incident on the named component, published when the page
 * publishes automatic incidents and a draft otherwise. Idempotent per alert incident and page.
 */
/** What a status_page node did: opened the incident, joined it, found it there already, or found no component. */
export type FlowComponentOutcome = "created" | "attached" | "unchanged" | "missing"

export const openForFlowComponent = (db: MapleDb, input: OpenForFlowComponentInput) =>
	Effect.gen(function* () {
		const rows = yield* db.run(
			PG.from(StatusPageComponents, "c")
				.innerJoin(StatusPages, "p", (c, p) => c.pageId.eq(p.id).and(c.orgId.eq(p.orgId)))
				.select(($) => ({ name: $.name, autoIncidents: $.p.autoIncidents }))
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.id.eq(input.componentId),
					$.pageId.eq(input.pageId),
				])
				.limit(1),
		)
		const component = rows[0]
		if (component === undefined) return "missing" as const
		yield* db.execute(
			Orm.sql`select pg_advisory_xact_lock(hashtext(${input.alertIncidentId}), hashtext('status_page_auto_incident'))`,
		)
		const existing = yield* db.run(
			PG.from(StatusPageIncidents)
				.select("id")
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.alertIncidentId.eq(input.alertIncidentId),
					$.pageId.eq(input.pageId),
				]),
		)
		const open = existing[0]
		if (open !== undefined) return yield* attachFlowComponent(db, input, open.id, component.name)
		const id = StatusPageIncidentId.make(randomUUID())
		const down = input.status === "down"
		yield* db.run(
			PG.insertInto(StatusPageIncidents).values({
				id,
				orgId: input.orgId,
				pageId: input.pageId,
				kind: "incident",
				title: down ? `${component.name} is down` : `${component.name} is degraded`,
				impact: down ? "major" : "minor",
				status: "investigating",
				published: component.autoIncidents === "publish",
				alertIncidentId: input.alertIncidentId,
				scheduledStart: null,
				scheduledEnd: null,
				startedAt: input.at,
				resolvedAt: null,
				createdBy: null,
				createdAt: input.at,
				updatedAt: input.at,
			}),
		)
		yield* db.run(
			PG.insertInto(StatusPageIncidentComponents)
				.values({ incidentId: id, componentId: input.componentId, orgId: input.orgId })
				.onConflictDoNothing(),
		)
		yield* db.run(
			PG.insertInto(StatusPageIncidentUpdates).values({
				id: StatusPageIncidentUpdateId.make(randomUUID()),
				orgId: input.orgId,
				incidentId: id,
				status: "investigating",
				body: `We are investigating ${down ? "an outage" : "degraded performance"} of ${component.name}.`,
				source: "auto",
				createdBy: null,
				overlayEntryId: null,
				createdAt: input.at,
			}),
		)
		yield* bumpPage(db, input.orgId, input.pageId)
		return "created" as const
	})

/** A later status_page node on a page this alert already opened an incident on: its component joins it. */
const attachFlowComponent = (
	db: MapleDb,
	input: OpenForFlowComponentInput,
	incidentId: StatusPageIncidentId,
	componentName: string,
) =>
	Effect.gen(function* () {
		const added = yield* db.run(
			PG.insertInto(StatusPageIncidentComponents)
				.values({ incidentId, componentId: input.componentId, orgId: input.orgId })
				.onConflictDoNothing()
				.returning(($) => ({ componentId: $.componentId })),
		)
		if (added.length === 0) return "unchanged" as const
		const down = input.status === "down"
		yield* db.run(
			PG.insertInto(StatusPageIncidentUpdates).values({
				id: StatusPageIncidentUpdateId.make(randomUUID()),
				orgId: input.orgId,
				incidentId,
				status: "investigating",
				body: `${componentName} is also affected: ${down ? "an outage" : "degraded performance"}.`,
				source: "auto",
				createdBy: null,
				overlayEntryId: null,
				createdAt: input.at,
			}),
		)
		yield* bumpPage(db, input.orgId, input.pageId)
		return "attached" as const
	})

/** Posts the auto resolve update on each just-resolved incident and republishes its page. */
const announceResolved = (
	db: MapleDb,
	orgId: OrgId,
	resolved: ReadonlyArray<{ readonly id: StatusPageIncidentId; readonly pageId: StatusPageId }>,
	at: number,
	recovered: boolean,
) =>
	Effect.forEach(
		resolved,
		(incident) =>
			db
				.run(
					PG.insertInto(StatusPageIncidentUpdates).values({
						id: StatusPageIncidentUpdateId.make(randomUUID()),
						orgId,
						incidentId: incident.id,
						status: "resolved",
						body: recovered
							? "Automated checks are passing again. This incident has been resolved."
							: "This incident has been resolved.",
						source: "auto",
						createdBy: null,
						overlayEntryId: null,
						createdAt: at,
					}),
				)
				.pipe(Effect.andThen(bumpPage(db, orgId, incident.pageId))),
		{ discard: true },
	)

/** Resolves the open status page incidents this alert incident opened; run inside a transaction. */
export const resolveForAlertIncident = (db: MapleDb, input: ResolveForAlertIncidentInput) =>
	Effect.gen(function* () {
		const resolved = yield* db.run(
			PG.update(StatusPageIncidents)
				.set({ status: "resolved", resolvedAt: input.at, updatedAt: input.at })
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.alertIncidentId.eq(input.alertIncidentId),
					$.status.neq("resolved"),
				])
				.returning(($) => ({ id: $.id, pageId: $.pageId })),
		)
		yield* announceResolved(db, input.orgId, resolved, input.at, input.recovered)
		return resolved.length
	})

const MissingAutoIncidentRow = Schema.Struct({
	id: AlertIncidentId,
	org_id: OrgId,
	rule_id: AlertRuleId,
	first_triggered_ms: Schema.Number,
})

/** How long after an alert opens the repair still opens its missing page incidents. */
export const AUTO_INCIDENT_OPEN_RETRY_MS = Num.multiply(15, 60_000)

/**
 * Opens page incidents the open hook missed (it runs after the alert commit, bounded, and may
 * fail), for critical alerts only: a warning, such as an expiring certificate, is not an outage. Only for alerts opened in the last 15 minutes, so a page incident someone deleted while
 * its alert stays open is not brought back. Each alert in its own transaction; returns how many.
 */
export const repairMissingAutoIncidents = (db: MapleDb, at: number) =>
	Effect.gen(function* () {
		// Anchored at the few opted-in pages (MATERIALIZED keeps the planner there), then down indexed
		// keys: components by page, monitors by id, alerts by (org, rule), page incidents by alert.
		const rows = yield* db.query(
			Orm.sql`
				WITH pages AS MATERIALIZED (
					SELECT id, org_id FROM status_pages WHERE auto_incidents <> 'off'
				)
				SELECT DISTINCT a.id, a.org_id, a.rule_id,
					(extract(epoch from a.first_triggered_at) * 1000)::float8 AS first_triggered_ms
				FROM pages p
				JOIN status_page_components c ON c.page_id = p.id AND c.org_id = p.org_id
				JOIN uptime_monitors m ON m.id = c.monitor_id AND m.org_id = p.org_id
				JOIN alert_incidents a ON a.org_id = m.org_id AND a.rule_id = m.alert_rule_id
				LEFT JOIN status_page_incidents i ON i.alert_incident_id = a.id AND i.page_id = p.id
				WHERE a.status <> 'resolved'
					AND a.flow_id IS NULL
					AND a.severity = 'critical'
					AND a.first_triggered_at >= ${msToSqlTimestamp(Num.subtract(at, AUTO_INCIDENT_OPEN_RETRY_MS))}::timestamptz
					AND i.id IS NULL
				ORDER BY first_triggered_ms
				LIMIT ${AUTO_INCIDENT_REPAIR_BATCH}`,
			MissingAutoIncidentRow,
		)
		const counts = yield* Effect.forEach(rows, (row) =>
			db.transaction(
				openForAlertIncident(db, {
					orgId: row.org_id,
					ruleId: row.rule_id,
					alertIncidentId: row.id,
					at: row.first_triggered_ms,
				}),
			),
		)
		return Arr.reduce(counts, 0, (sum, n) => Num.sum(sum, n))
	})

/** Auto incidents one repair pass resolves at most. */
export const AUTO_INCIDENT_REPAIR_BATCH = 50

/**
 * Open auto incidents whose alert incident is resolved or gone: the resolve hook runs after
 * the alert commit and may have failed. Resolves each in its own transaction; returns how many.
 */
export const repairOrphanedAutoIncidents = (db: MapleDb, at: number) =>
	Effect.gen(function* () {
		const orphans = yield* db.run(
			PG.from(StatusPageIncidents, "i")
				.leftJoin(AlertIncidents, "a", (i, a) => i.alertIncidentId.eq(a.id).and(i.orgId.eq(a.orgId)))
				.select(($) => ({ id: $.id, orgId: $.orgId }))
				.where(($) => [
					$.alertIncidentId.isNotNull(),
					$.status.neq("resolved"),
					PG.or($.a.id.isNull(), $.a.status.eq("resolved")),
				])
				.orderBy(["id", "asc"])
				.limit(AUTO_INCIDENT_REPAIR_BATCH),
		)
		const counts = yield* Effect.forEach(orphans, (orphan) =>
			db.transaction(
				Effect.gen(function* () {
					// Guarded on status: a resolve landing meanwhile wins and posts its own update.
					const resolved = yield* db.run(
						PG.update(StatusPageIncidents)
							.set({ status: "resolved", resolvedAt: at, updatedAt: at })
							.where(($) => [
								$.orgId.eq(orphan.orgId),
								$.id.eq(orphan.id),
								$.status.neq("resolved"),
							])
							.returning(($) => ({ id: $.id, pageId: $.pageId })),
					)
					yield* announceResolved(db, orphan.orgId, resolved, at, false)
					return resolved.length
				}),
			),
		)
		return Arr.reduce(counts, 0, (sum, n) => Num.sum(sum, n))
	})
