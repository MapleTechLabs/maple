import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertIncidents,
	StatusPageAutoIncidentOpenings,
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
import {
	DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
	renderAutoIncident,
	STATUS_PAGE_AUTO_INCIDENT_DELAY_MAX_MINUTES,
	type StatusPageAutoIncidentTemplate,
} from "@maple/domain/status-page"
import { bumpPage } from "./outbox"

// Status page incidents opened and resolved by an uptime monitor's alert incident, on every
// page that opted in (`auto_incidents`) and shows a component on that monitor.

const MINUTE_MS = 60_000

export interface OpenForAlertIncidentInput {
	readonly orgId: OrgId
	readonly ruleId: AlertRuleId
	readonly alertIncidentId: AlertIncidentId
	/** When the monitor went down. */
	readonly at: number
	/** Now: a page whose delay has not passed since `at` is left to the repair sweep. */
	readonly now: number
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
	readonly template: StatusPageAutoIncidentTemplate
	readonly components: ReadonlyArray<{ readonly id: StatusPageComponentId; readonly name: string }>
}

const groupByPage = (
	rows: ReadonlyArray<{
		readonly pageId: StatusPageId
		readonly autoIncidents: StatusPageAutoIncidents
		readonly template: StatusPageAutoIncidentTemplate
		readonly componentId: StatusPageComponentId
		readonly componentName: string
	}>,
): ReadonlyArray<PageComponents> =>
	Arr.map([...new Set(Arr.map(rows, (row) => row.pageId))], (pageId) => {
		const forPage = Arr.filter(rows, (row) => row.pageId === pageId)
		return {
			pageId,
			publish: forPage[0]?.autoIncidents === "publish",
			template: forPage[0]?.template ?? DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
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
					template: $.p.autoIncidentTemplate,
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
		const pages = Arr.filter(
			groupByPage(rows),
			(page) => Num.sum(input.at, Num.multiply(page.template.delay_minutes, MINUTE_MS)) <= input.now,
		)
		if (pages.length === 0) return 0
		// The claim serializes two ticks opening the same alert incident, and outlives the page's incident.
		const claimed = yield* db.run(
			PG.insertInto(StatusPageAutoIncidentOpenings)
				.values(
					Arr.map(pages, (page) => ({
						pageId: page.pageId,
						alertIncidentId: input.alertIncidentId,
						orgId: input.orgId,
					})),
				)
				.onConflictDoNothing()
				.returning(($) => ({ pageId: $.pageId })),
		)
		const existing = yield* db.run(
			PG.from(StatusPageIncidents)
				.select(($) => ({ pageId: $.pageId }))
				.where(($) => [$.orgId.eq(input.orgId), $.alertIncidentId.eq(input.alertIncidentId)]),
		)
		const isOf = (page: PageComponents) => (row: { readonly pageId: StatusPageId }) =>
			row.pageId === page.pageId
		const toOpen = Arr.filter(
			pages,
			(page) => Arr.some(claimed, isOf(page)) && !Arr.some(existing, isOf(page)),
		)
		yield* Effect.forEach(
			toOpen,
			(page) =>
				Effect.gen(function* () {
					const id = StatusPageIncidentId.make(randomUUID())
					const text = renderAutoIncident(page.template, page.components[0]?.name ?? "A service")
					yield* db.run(
						PG.insertInto(StatusPageIncidents).values({
							id,
							orgId: input.orgId,
							pageId: page.pageId,
							kind: "incident",
							title: text.title,
							impact: page.template.impact,
							status: "investigating",
							published: page.publish,
							alertIncidentId: input.alertIncidentId,
							scheduledStart: null,
							scheduledEnd: null,
							startedAt: input.at,
							resolvedAt: null,
							createdBy: null,
							createdAt: input.now,
							updatedAt: input.now,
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
							body: text.message,
							source: "auto",
							createdBy: null,
							overlayEntryId: null,
							createdAt: input.now,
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

/** Posts the automatic update on each incident and republishes its page. */
const announce = (
	db: MapleDb,
	orgId: OrgId,
	incidents: ReadonlyArray<{ readonly id: StatusPageIncidentId; readonly pageId: StatusPageId }>,
	at: number,
	update: { readonly status: "resolved" | "monitoring"; readonly body: string },
) =>
	Effect.forEach(
		incidents,
		(incident) =>
			db
				.run(
					PG.insertInto(StatusPageIncidentUpdates).values({
						id: StatusPageIncidentUpdateId.make(randomUUID()),
						orgId,
						incidentId: incident.id,
						...update,
						source: "auto",
						createdBy: null,
						overlayEntryId: null,
						createdAt: at,
					}),
				)
				.pipe(Effect.andThen(bumpPage(db, orgId, incident.pageId))),
		{ discard: true },
	)

/**
 * Ends the automatic side of these locked, open incidents. One only Maple posted to is resolved; one a
 * person posted to is theirs to close: it is unlinked, and moves to Monitoring when checks recovered.
 */
const settleIncidents = (
	db: MapleDb,
	orgId: OrgId,
	open: ReadonlyArray<{ readonly id: StatusPageIncidentId; readonly pageId: StatusPageId }>,
	at: number,
	recovered: boolean,
) =>
	Effect.gen(function* () {
		if (open.length === 0) return 0
		const posted = yield* db.run(
			PG.from(StatusPageIncidentUpdates)
				.select(($) => ({ incidentId: $.incidentId, createdAt: $.createdAt }))
				.where(($) => [
					$.orgId.eq(orgId),
					PG.inList(
						$.incidentId,
						Arr.map(open, (incident) => incident.id),
					),
					$.source.neq("auto"),
				]),
		)
		const hasPerson = (incident: { readonly id: StatusPageIncidentId }) =>
			Arr.some(posted, (update) => update.incidentId === incident.id)
		const handled = Arr.filter(open, hasPerson)
		const untouched = Arr.filter(open, (incident) => !hasPerson(incident))
		// `at` is when the tick began: Maple's update still follows one a person posted since.
		const handledAt = Arr.reduce(posted, at, (latest, update) =>
			Num.max(latest, Num.increment(update.createdAt)),
		)
		const set = (
			ids: ReadonlyArray<StatusPageIncidentId>,
			updatedAt: number,
			values: {
				readonly status?: "resolved" | "monitoring"
				readonly resolvedAt?: number
				readonly alertIncidentId?: null
			},
		) =>
			ids.length === 0
				? Effect.void
				: db.run(
						PG.update(StatusPageIncidents)
							.set({ ...values, updatedAt })
							.where(($) => [$.orgId.eq(orgId), PG.inList($.id, ids)]),
					)
		const idsOf = (incidents: typeof open) => Arr.map(incidents, (incident) => incident.id)
		yield* set(idsOf(untouched), at, { status: "resolved", resolvedAt: at })
		yield* announce(db, orgId, untouched, at, {
			status: "resolved",
			body: recovered
				? "Automated checks are passing again. This incident has been resolved."
				: "This incident has been resolved.",
		})
		yield* set(idsOf(handled), handledAt, {
			alertIncidentId: null,
			...(recovered ? { status: "monitoring" as const } : undefined),
		})
		if (recovered)
			yield* announce(db, orgId, handled, handledAt, {
				status: "monitoring",
				body: "Automated checks are passing again. We are monitoring the result.",
			})
		return open.length
	})

/** Settles the open status page incidents this alert incident opened; run inside a transaction. */
export const resolveForAlertIncident = (db: MapleDb, input: ResolveForAlertIncidentInput) =>
	Effect.gen(function* () {
		// Locked first: an update being posted commits before its author is looked for.
		const open = yield* db.run(
			PG.from(StatusPageIncidents)
				.select(($) => ({ id: $.id, pageId: $.pageId }))
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.alertIncidentId.eq(input.alertIncidentId),
					$.status.neq("resolved"),
				])
				.orderBy(["id", "asc"])
				.forUpdate(),
		)
		return yield* settleIncidents(db, input.orgId, open, input.at, input.recovered)
	})

const LiveAlertRow = Schema.Struct({ id: AlertIncidentId })

const MissingAutoIncidentRow = Schema.Struct({
	id: AlertIncidentId,
	org_id: OrgId,
	rule_id: AlertRuleId,
	first_triggered_ms: Schema.Number,
})

/** How long after an alert opens the repair still opens its page incidents: the longest delay and a margin. */
const AUTO_INCIDENT_OPEN_WINDOW_MS = Num.multiply(
	Num.sum(STATUS_PAGE_AUTO_INCIDENT_DELAY_MAX_MINUTES, 15),
	MINUTE_MS,
)

/**
 * Opens page incidents whose delay has passed or that the open hook missed, for critical alerts only:
 * an expiring certificate is not an outage. One a page already opened and someone deleted stays gone.
 */
export const repairMissingAutoIncidents = (db: MapleDb, at: number) =>
	Effect.gen(function* () {
		// Anchored at the few opted-in pages (MATERIALIZED keeps the planner there), then down indexed
		// keys: components by page, monitors by id, alerts by (org, rule), page incidents by alert.
		const rows = yield* db.query(
			Orm.sql`
				WITH pages AS MATERIALIZED (
					SELECT id, org_id,
						make_interval(mins => (auto_incident_template->>'delay_minutes')::int) AS delay
					FROM status_pages WHERE auto_incidents <> 'off'
				)
				SELECT DISTINCT a.id, a.org_id, a.rule_id,
					(extract(epoch from a.first_triggered_at) * 1000)::float8 AS first_triggered_ms
				FROM pages p
				JOIN status_page_components c ON c.page_id = p.id AND c.org_id = p.org_id
				JOIN uptime_monitors m ON m.id = c.monitor_id AND m.org_id = p.org_id
				JOIN alert_incidents a ON a.org_id = m.org_id AND a.rule_id = m.alert_rule_id
				LEFT JOIN status_page_auto_incident_openings o ON o.page_id = p.id AND o.alert_incident_id = a.id
				LEFT JOIN status_page_incidents i ON i.alert_incident_id = a.id AND i.page_id = p.id
				WHERE a.status <> 'resolved'
					AND a.flow_id IS NULL
					AND a.severity = 'critical'
					AND a.first_triggered_at + p.delay <= ${msToSqlTimestamp(at)}::timestamptz
					AND a.first_triggered_at >= ${msToSqlTimestamp(Num.subtract(at, AUTO_INCIDENT_OPEN_WINDOW_MS))}::timestamptz
					AND o.page_id IS NULL
					AND i.id IS NULL
				ORDER BY first_triggered_ms
				LIMIT ${AUTO_INCIDENT_REPAIR_BATCH}`,
			MissingAutoIncidentRow,
		)
		const counts = yield* Effect.forEach(rows, (row) =>
			db.transaction(
				Effect.gen(function* () {
					// Locked until the page incidents commit, so a recovery landing meanwhile settles them.
					const live = yield* db.query(
						Orm.sql`SELECT id FROM alert_incidents
							WHERE org_id = ${row.org_id} AND id = ${row.id} AND status <> 'resolved' FOR SHARE`,
						LiveAlertRow,
					)
					if (live.length === 0) return 0
					return yield* openForAlertIncident(db, {
						orgId: row.org_id,
						ruleId: row.rule_id,
						alertIncidentId: row.id,
						at: row.first_triggered_ms,
						now: at,
					})
				}),
			),
		)
		return Arr.reduce(counts, 0, (sum, n) => Num.sum(sum, n))
	})

/** Auto incidents one repair pass resolves at most. */
export const AUTO_INCIDENT_REPAIR_BATCH = 50

/**
 * Open auto incidents whose alert incident is resolved or gone: the resolve hook runs after
 * the alert commit and may have failed. Settles each in its own transaction; returns how many.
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
					// Read again under the lock: a resolve or unlink landing meanwhile wins.
					const open = yield* db.run(
						PG.from(StatusPageIncidents)
							.select(($) => ({ id: $.id, pageId: $.pageId }))
							.where(($) => [
								$.orgId.eq(orphan.orgId),
								$.id.eq(orphan.id),
								$.alertIncidentId.isNotNull(),
								$.status.neq("resolved"),
							])
							.forUpdate(),
					)
					return yield* settleIncidents(db, orphan.orgId, open, at, false)
				}),
			),
		)
		return Arr.reduce(counts, 0, (sum, n) => Num.sum(sum, n))
	})
