import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	StatusPageComponents,
	StatusPageCustomDomains,
	StatusPageIncidentComponents,
	StatusPageIncidents,
	StatusPageIncidentUpdates,
	StatusPages,
	StatusPageComponentDaily,
	UptimeMonitorDaily,
	UptimeMonitors,
	UptimeMonitorStates,
} from "@maple/db/tables"
import type { StatusPageValidationError } from "@maple/domain/http"
import { normalizeStatusPageConfig, type StatusPagePreviewParams } from "@maple/domain/http/v2"
import {
	StatusPageComponentId,
	StatusPageId,
	type OrgId,
	type StatusPageComponentStatus,
	type StatusPageIncidentId,
	type StatusPageIncidentImpact,
	type StatusPageIncidentKind,
	type StatusPageIncidentStatus,
	type StatusPageUpdateSource,
	type StatusPageVisibility,
	type UptimeMonitorId,
	type UptimeMonitorStatus,
} from "@maple/primitives"
import {
	DEFAULT_STATUS_PAGE_THEME,
	deriveComponentStatus,
	fillDays,
	incidentComponentStatus,
	isActiveIncident,
	isListedIncident,
	lastDays,
	STATUS_PAGE_HISTORY_DAYS,
	STATUS_PAGE_SNAPSHOT_VERSION,
	StatusPageSlug,
	StatusPageTheme,
	themeContrastIssue,
	isStatusPageImageSource,
	type StatusPageSnapshot,
	statusPageOrgKey,
	type StatusPageIncidentHistoryEntry,
	type StatusPageSnapshotIncident,
	utcDay,
} from "@maple/domain/status-page"
import {
	Number as Num,
	Context,
	Effect,
	Layer,
	Order,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { ensureMonitorsInOrg } from "./monitors"
import { StatusPageGoneError, StatusPagePublishDbError } from "./publish-errors"

/** Most resolved incidents one snapshot indexes for the calendar: about one a day for a year. */
const STATUS_PAGE_INCIDENT_INDEX_LIMIT = 500

const DAY_MS = 86_400_000

export interface SnapshotPageInput {
	readonly id: StatusPageId
	readonly name: string
	readonly slug: string
	/** `statusPageOrgKey` of the page's org: the first part of its hosted address. */
	readonly orgKey: string
	readonly description: string | null
	readonly websiteUrl: string | null
	readonly logoUrl: string | null
	readonly logoDarkUrl: string | null
	readonly faviconUrl: string | null
	readonly supportUrl: string | null
	readonly privacyUrl: string | null
	readonly termsUrl: string | null
	readonly theme: StatusPageTheme
	readonly showPoweredBy: boolean
	readonly breakGlassTokenSha256: string | null
	readonly visibility: StatusPageVisibility
	/** Published only while the page is `password`: the hash of a page made public stays home. */
	readonly passwordHash: string | null
	readonly revision: number
	/** The page's custom domain once it serves traffic; null otherwise. */
	readonly customDomain: string | null
}

export interface SnapshotComponentInput {
	readonly id: StatusPageComponentId
	readonly name: string
	readonly description: string | null
	readonly groupName: string | null
	readonly monitorId: UptimeMonitorId | null
	/** The day this monitor took over from another; earlier days are `componentDaily`. */
	readonly monitorSinceDay: string | null
	readonly manualStatus: StatusPageComponentStatus | null
	readonly showUptime: boolean
	/** Null when there is no monitor or it has no state row yet. */
	readonly monitorStatus: UptimeMonitorStatus | null
}

export interface SnapshotDailyInput {
	readonly monitorId: UptimeMonitorId
	readonly day: string
	readonly checks: number
	readonly failures: number
	readonly downChecks: number
}

/** A past day kept from a component's earlier monitor. */
export interface SnapshotComponentDailyInput extends Omit<SnapshotDailyInput, "monitorId"> {
	readonly componentId: StatusPageComponentId
}

export interface SnapshotIncidentInput {
	readonly id: StatusPageIncidentId
	readonly kind: StatusPageIncidentKind
	readonly title: string
	readonly impact: StatusPageIncidentImpact
	readonly status: StatusPageIncidentStatus
	readonly published: boolean
	readonly startedAt: number
	readonly resolvedAt: number | null
	readonly scheduledStart: number | null
	readonly scheduledEnd: number | null
}

export interface SnapshotUpdateInput {
	readonly id: string
	readonly incidentId: StatusPageIncidentId
	readonly status: StatusPageIncidentStatus
	readonly body: string
	readonly source: StatusPageUpdateSource
	/** The break-glass entry it was imported from, if any. */
	readonly overlayEntryId: string | null
	readonly createdAt: number
}

export interface SnapshotInput {
	readonly page: SnapshotPageInput
	readonly components: ReadonlyArray<SnapshotComponentInput>
	readonly daily: ReadonlyArray<SnapshotDailyInput>
	readonly componentDaily: ReadonlyArray<SnapshotComponentDailyInput>
	readonly incidents: ReadonlyArray<SnapshotIncidentInput>
	readonly updates: ReadonlyArray<SnapshotUpdateInput>
	readonly incidentComponents: ReadonlyArray<{
		readonly incidentId: StatusPageIncidentId
		readonly componentId: StatusPageComponentId
	}>
	readonly nowMs: number
}

/**
 * Whether the incident belongs in the calendar index: it started, or was still open, within the
 * last `STATUS_PAGE_HISTORY_DAYS`. Maintenance that has not started yet has no days to mark.
 */
export const isIndexedIncident = (incident: SnapshotIncidentInput, nowMs: number): boolean =>
	incident.published &&
	!(incident.kind === "maintenance" && incident.status === "scheduled") &&
	(incident.resolvedAt ?? nowMs) >= Num.subtract(nowMs, Num.multiply(STATUS_PAGE_HISTORY_DAYS, DAY_MS))

/** The snapshot for already-read rows; no I/O, so the rules are testable without a database. */
const byStartedAtDesc = Order.flip(
	Order.mapInput(Order.Number, (incident: SnapshotIncidentInput) => incident.startedAt),
)
const updatesNewestFirst = Order.combine(
	Order.flip(Order.mapInput(Order.Number, (update: SnapshotUpdateInput) => update.createdAt)),
	(a: SnapshotUpdateInput, b: SnapshotUpdateInput) => Str.localeCompare(a.id)(b.id),
)

export const toSnapshot = (input: SnapshotInput): StatusPageSnapshot => {
	const days = lastDays(input.nowMs, STATUS_PAGE_HISTORY_DAYS)
	const firstDay = days[0] ?? ""
	const daily = Arr.filter(input.daily, (row) => row.day >= firstDay)
	const rowsOf = (
		component: SnapshotComponentInput,
	): ReadonlyArray<Omit<SnapshotDailyInput, "monitorId">> => {
		const since = component.monitorSinceDay
		const own = Arr.filter(daily, (row) => row.monitorId === component.monitorId)
		if (since === null) return own
		return [
			...Arr.filter(
				input.componentDaily,
				(row) => row.componentId === component.id && row.day >= firstDay && row.day < since,
			),
			...Arr.filter(own, (row) => row.day >= since),
		]
	}
	const componentIdsOf = (incidentId: StatusPageIncidentId): ReadonlyArray<string> =>
		Arr.map(
			Arr.filter(input.incidentComponents, (link) => link.incidentId === incidentId),
			(link) => link.componentId,
		)

	const incidents: ReadonlyArray<StatusPageSnapshotIncident> = Arr.map(
		Arr.sort(
			Arr.filter(input.incidents, (incident) => isListedIncident(incident, input.nowMs)),
			byStartedAtDesc,
		),
		(incident) => {
			const updates = Arr.sort(
				Arr.filter(input.updates, (update) => update.incidentId === incident.id),
				updatesNewestFirst,
			)
			const first = updates.at(-1)
			return {
				id: incident.id,
				kind: incident.kind,
				title: incident.title,
				impact: incident.impact,
				status: incident.status,
				startedAt: incident.startedAt,
				resolvedAt: incident.resolvedAt,
				scheduledStart: incident.scheduledStart,
				scheduledEnd: incident.scheduledEnd,
				componentIds: componentIdsOf(incident.id),
				// The first update came from break-glass: `bg-<entry>` follow-ups still target it.
				openedByOverlayEntryId: first?.source === "break_glass" ? first.overlayEntryId : null,
				updates: Arr.map(updates, (update) => ({
					// An imported break-glass update keeps the id visitors and feed readers already saw.
					id: update.overlayEntryId ?? update.id,
					status: update.status,
					body: update.body,
					at: update.createdAt,
					source: update.source,
					overlayEntryId: update.overlayEntryId,
				})),
			}
		},
	)
	const active = Arr.filter(incidents, isActiveIncident)
	const incidentHistory: ReadonlyArray<StatusPageIncidentHistoryEntry> = Arr.map(
		Arr.sort(
			Arr.filter(input.incidents, (incident) => isIndexedIncident(incident, input.nowMs)),
			byStartedAtDesc,
		),
		(incident) => ({
			id: incident.id,
			title: incident.title,
			kind: incident.kind,
			impact: incident.impact,
			startedAt: incident.startedAt,
			resolvedAt: incident.resolvedAt,
			componentIds: componentIdsOf(incident.id),
		}),
	)

	const components = Arr.map(input.components, (component) => ({
		id: component.id,
		name: component.name,
		description: component.description,
		group: component.groupName,
		status: deriveComponentStatus({
			monitorStatus: component.monitorStatus,
			manualStatus: component.manualStatus,
			incidentStatuses: Arr.map(
				Arr.filter(active, (incident) => incident.componentIds.includes(component.id)),
				incidentComponentStatus,
			),
		}),
		baseStatus: deriveComponentStatus({
			monitorStatus: component.monitorStatus,
			manualStatus: component.manualStatus,
			incidentStatuses: [],
		}),
		showUptime: component.showUptime,
		monitored: component.monitorId !== null,
		days:
			component.monitorId === null || !component.showUptime
				? []
				: fillDays(
						days,
						Arr.map(rowsOf(component), (row) => ({
							day: row.day,
							checks: row.checks,
							failures: row.failures,
							downChecks: row.downChecks,
						})),
					),
	}))

	return {
		schemaVersion: STATUS_PAGE_SNAPSHOT_VERSION,
		pageId: input.page.id,
		revision: input.page.revision,
		generatedAt: input.nowMs,
		page: {
			name: input.page.name,
			slug: input.page.slug,
			orgKey: input.page.orgKey,
			description: input.page.description,
			websiteUrl: input.page.websiteUrl,
			logoUrl: input.page.logoUrl,
			logoDarkUrl: input.page.logoDarkUrl,
			faviconUrl: input.page.faviconUrl,
			supportUrl: input.page.supportUrl,
			theme: input.page.theme,
			showPoweredBy: input.page.showPoweredBy,
			privacyUrl: input.page.privacyUrl,
			termsUrl: input.page.termsUrl,
			customDomain: input.page.customDomain,
			visibility: input.page.visibility,
		},
		breakGlassTokenSha256: input.page.breakGlassTokenSha256,
		passwordHash: input.page.visibility === "password" ? input.page.passwordHash : null,
		components,
		incidents,
		incidentHistory,
	}
}

/** A page that has no row yet: what the builder previews before anything is saved. */
export interface StatusPageDraft {
	readonly page: Omit<
		SnapshotPageInput,
		"id" | "orgKey" | "breakGlassTokenSha256" | "passwordHash" | "revision" | "customDomain"
	>
	readonly components: ReadonlyArray<
		Omit<SnapshotComponentInput, "id" | "monitorStatus" | "monitorSinceDay"> & {
			/** The saved component this one edits: its kept days show here too. */
			readonly savedId: StatusPageComponentId | null
		}
	>
}

/** Synthetic ids for a draft: fixed UUIDs, the page's ending in 0 and component `i`'s in `i + 1`. */
const draftUuid = (n: number) => `00000000-0000-4000-8000-${Str.padStart(12, "0")(n.toString(16))}`
export const DRAFT_PAGE_ID = StatusPageId.make(draftUuid(0))
export const draftComponentId = (index: number) => StatusPageComponentId.make(draftUuid(Num.increment(index)))

const DRAFT_PLACEHOLDER_NAME = "Status page"
const DRAFT_PLACEHOLDER_SLUG = "preview"
const isSlug = Schema.is(StatusPageSlug)
const isTheme = Schema.is(StatusPageTheme)

const imageOrNull = (value: string | null) =>
	value !== null && isStatusPageImageSource(value) ? value : null

const httpsOrNull = (value: string | null) =>
	value !== null && URL.canParse(value) && new URL(value).protocol === "https:" ? value : null

/** A config as typed so far, as a draft: blanks, an invalid slug and an unreadable theme fall back. */
export const toStatusPageDraft = (params: StatusPagePreviewParams): StatusPageDraft => {
	const config = normalizeStatusPageConfig(params)
	const theme =
		isTheme(config.theme) && themeContrastIssue(config.theme) === null
			? config.theme
			: DEFAULT_STATUS_PAGE_THEME
	return {
		page: {
			name: config.name.length === 0 ? DRAFT_PLACEHOLDER_NAME : config.name,
			slug: isSlug(config.slug) ? config.slug : DRAFT_PLACEHOLDER_SLUG,
			description: config.description,
			websiteUrl: httpsOrNull(config.website_url),
			logoUrl: imageOrNull(config.logo_url),
			logoDarkUrl: imageOrNull(config.logo_dark_url),
			faviconUrl: imageOrNull(config.favicon_url),
			supportUrl: httpsOrNull(config.support_url),
			privacyUrl: httpsOrNull(config.privacy_url),
			termsUrl: httpsOrNull(config.terms_url),
			theme,
			showPoweredBy: config.show_powered_by,
			visibility: config.visibility,
		},
		components: Arr.map(config.components, (component) => ({
			savedId: component.id ?? null,
			name: component.name,
			description: component.description,
			groupName: component.group,
			monitorId: component.monitor_id,
			manualStatus: component.manual_status,
			showUptime: component.show_uptime,
		})),
	}
}

/** One org's daily rows since `firstDay` and current statuses for these monitors. Read-only. */
const readMonitorData = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	monitorIds: ReadonlyArray<UptimeMonitorId>,
	firstDay: string,
) {
	if (monitorIds.length === 0)
		return { daily: [], statuses: new Map<UptimeMonitorId, UptimeMonitorStatus>() }
	const daily = yield* db.run(
		PG.from(UptimeMonitorDaily)
			.select(($) => ({
				monitorId: $.monitorId,
				day: $.day,
				checks: $.checks,
				failures: $.failures,
				downChecks: $.downChecks,
			}))
			.where(($) => [$.orgId.eq(orgId), PG.inList($.monitorId, monitorIds), $.day.gte(firstDay)]),
	)
	const states = yield* db.run(
		PG.from(UptimeMonitorStates)
			.select(($) => ({ monitorId: $.monitorId, status: $.status }))
			.where(($) => [$.orgId.eq(orgId), PG.inList($.monitorId, monitorIds)]),
	)
	return { daily, statuses: new Map(Arr.map(states, (state) => [state.monitorId, state.status])) }
})

/** Past days kept from these components' earlier monitors. */
const readComponentDaily = (
	db: MapleDb,
	orgId: OrgId,
	componentIds: ReadonlyArray<StatusPageComponentId>,
	firstDay: string,
) =>
	componentIds.length === 0
		? Effect.succeed([])
		: db.run(
				PG.from(StatusPageComponentDaily)
					.select(($) => ({
						componentId: $.componentId,
						day: $.day,
						checks: $.checks,
						failures: $.failures,
						downChecks: $.downChecks,
					}))
					.where(($) => [
						$.orgId.eq(orgId),
						PG.inList($.componentId, componentIds),
						$.day.gte(firstDay),
					]),
			)

/** The saved components a draft edits; on a page never published a monitor change keeps nothing. */
const readSavedComponents = (db: MapleDb, orgId: OrgId, componentIds: ReadonlyArray<StatusPageComponentId>) =>
	componentIds.length === 0
		? Effect.succeed([])
		: db.run(
				PG.from(StatusPageComponents, "c")
					.innerJoin(StatusPages, "p", (c, p) => c.pageId.eq(p.id).and(c.orgId.eq(p.orgId)))
					.select(($) => ({
						id: $.id,
						monitorId: $.monitorId,
						monitorSinceDay: $.monitorSinceDay,
					}))
					.where(($) => [$.orgId.eq(orgId), PG.inList($.id, componentIds), $.p.draft.eq(false)]),
			)

const uniqueMonitorIds = (components: ReadonlyArray<{ readonly monitorId: UptimeMonitorId | null }>) => [
	...new Set(Arr.flatMap(components, (c) => (c.monitorId === null ? [] : [c.monitorId]))),
]

export interface StatusPageSnapshotBuilderApi {
	/** Reads the page by id (a system path: every later query is scoped to its org). */
	readonly build: (
		pageId: StatusPageId,
		nowMs: number,
	) => Effect.Effect<StatusPageSnapshot, StatusPageGoneError | StatusPagePublishDbError>
	/**
	 * The snapshot a draft would publish, over the org's real uptime history; no incidents and no
	 * writes. A monitor outside the org fails validation.
	 */
	readonly buildDraft: (
		orgId: OrgId,
		draft: StatusPageDraft,
		nowMs: number,
	) => Effect.Effect<StatusPageSnapshot, StatusPageValidationError | StatusPagePublishDbError>
	/**
	 * Newest scheduled check (the prober's pulse); null when none ran lately. Across all orgs for the
	 * edge heartbeat (a system read), or one org's monitors when `orgId` is given.
	 */
	readonly probesSeenAt: (
		nowMs: number,
		orgId?: OrgId,
	) => Effect.Effect<number | null, StatusPagePublishDbError>
}

const toDbError = makePersistenceErrorMapper(StatusPagePublishDbError, "Status page snapshot read failed")

export class StatusPageSnapshotBuilder extends Context.Service<
	StatusPageSnapshotBuilder,
	StatusPageSnapshotBuilderApi
>()("@maple/backend/services/status-pages/StatusPageSnapshotBuilder", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "StatusPageSnapshotBuilder", toDbError)

		const build = Effect.fn("StatusPageSnapshotBuilder.build")(function* (
			pageId: StatusPageId,
			nowMs: number,
		) {
			yield* Effect.annotateCurrentSpan({ "maple.status_page.id": pageId })
			const firstDay = lastDays(nowMs, STATUS_PAGE_HISTORY_DAYS)[0] ?? ""
			// The calendar index starts where the bars do, midnight UTC of the first day; updates are read
			// only for the listed incidents.
			const indexCutoff = Num.subtract(
				Num.subtract(nowMs, Num.remainder(nowMs, DAY_MS)),
				Num.multiply(Num.decrement(STATUS_PAGE_HISTORY_DAYS), DAY_MS),
			)
			const input = yield* dbExecute((db) =>
				Effect.gen(function* () {
					const [page] = yield* db.run(
						PG.from(StatusPages)
							.select(($) => ({
								id: $.id,
								orgId: $.orgId,
								name: $.name,
								slug: $.slug,
								description: $.description,
								websiteUrl: $.websiteUrl,
								logoUrl: $.logoUrl,
								logoDarkUrl: $.logoDarkUrl,
								faviconUrl: $.faviconUrl,
								supportUrl: $.supportUrl,
								privacyUrl: $.privacyUrl,
								termsUrl: $.termsUrl,
								theme: $.theme,
								showPoweredBy: $.showPoweredBy,
								breakGlassTokenSha256: $.breakGlassTokenSha256,
								visibility: $.visibility,
								passwordHash: $.passwordHash,
								revision: $.revision,
							}))
							.where(($) => [$.id.eq(pageId)])
							.limit(1),
					)
					if (page === undefined) return null
					const orgId = page.orgId
					const [domain] = yield* db.run(
						PG.from(StatusPageCustomDomains)
							.select(($) => ({ hostname: $.hostname }))
							.where(($) => [$.pageId.eq(pageId), $.status.eq("active")])
							.limit(1),
					)
					const rows = yield* db.run(
						PG.from(StatusPageComponents)
							.select(($) => ({
								id: $.id,
								name: $.name,
								description: $.description,
								groupName: $.groupName,
								monitorId: $.monitorId,
								monitorSinceDay: $.monitorSinceDay,
								manualStatus: $.manualStatus,
								showUptime: $.showUptime,
								position: $.position,
							}))
							.where(($) => [$.orgId.eq(orgId), $.pageId.eq(pageId)])
							.orderBy(["position", "asc"], ["id", "asc"]),
					)
					const { daily, statuses } = yield* readMonitorData(
						db,
						orgId,
						uniqueMonitorIds(rows),
						firstDay,
					)
					const replacedIds = Arr.map(
						Arr.filter(rows, (row) => row.monitorSinceDay !== null),
						(row) => row.id,
					)
					const componentDaily = yield* readComponentDaily(db, orgId, replacedIds, firstDay)
					const components = Arr.map(rows, (row) => ({
						...row,
						monitorStatus: row.monitorId === null ? null : (statuses.get(row.monitorId) ?? null),
					}))
					const incidentFields = PG.from(StatusPageIncidents).select(($) => ({
						id: $.id,
						kind: $.kind,
						title: $.title,
						impact: $.impact,
						status: $.status,
						published: $.published,
						startedAt: $.startedAt,
						resolvedAt: $.resolvedAt,
						scheduledStart: $.scheduledStart,
						scheduledEnd: $.scheduledEnd,
					}))
					// Open incidents always, however old; resolved ones are capped, most recently resolved first.
					const open = yield* db.run(
						incidentFields.where(($) => [
							$.orgId.eq(orgId),
							$.pageId.eq(pageId),
							$.published.eq(true),
							$.resolvedAt.isNull(),
						]),
					)
					const resolved = yield* db.run(
						incidentFields
							.where(($) => [
								$.orgId.eq(orgId),
								$.pageId.eq(pageId),
								$.published.eq(true),
								$.resolvedAt.gte(indexCutoff),
							])
							.orderBy(["resolvedAt", "desc"], ["id", "desc"])
							.limit(STATUS_PAGE_INCIDENT_INDEX_LIMIT),
					)
					const incidents = [...open, ...resolved]
					const incidentIds = Arr.map(
						Arr.filter(incidents, (incident) => isListedIncident(incident, nowMs)),
						(incident) => incident.id,
					)
					const updates =
						incidentIds.length === 0
							? []
							: yield* db.run(
									PG.from(StatusPageIncidentUpdates)
										.select(($) => ({
											id: $.id,
											incidentId: $.incidentId,
											status: $.status,
											body: $.body,
											source: $.source,
											overlayEntryId: $.overlayEntryId,
											createdAt: $.createdAt,
										}))
										.where(($) => [
											$.orgId.eq(orgId),
											PG.inList($.incidentId, incidentIds),
										]),
								)
					// Listed incidents, and indexed ones too: the bars mark the components each touched.
					const indexedIds = Arr.map(
						Arr.filter(
							incidents,
							(incident) =>
								isListedIncident(incident, nowMs) || isIndexedIncident(incident, nowMs),
						),
						(incident) => incident.id,
					)
					const incidentComponents =
						indexedIds.length === 0
							? []
							: yield* db.run(
									PG.from(StatusPageIncidentComponents)
										.select(($) => ({
											incidentId: $.incidentId,
											componentId: $.componentId,
										}))
										.where(($) => [
											$.orgId.eq(orgId),
											PG.inList($.incidentId, indexedIds),
										]),
								)
					return {
						page: {
							...page,
							orgKey: yield* statusPageOrgKey(orgId),
							customDomain: domain?.hostname ?? null,
						},
						components,
						daily,
						componentDaily,
						incidents,
						updates,
						incidentComponents,
					}
				}),
			)
			if (input === null) {
				return yield* new StatusPageGoneError({ message: `Status page ${pageId} not found`, pageId })
			}
			yield* Effect.annotateCurrentSpan({
				"maple.status_page.components": input.components.length,
				"maple.status_page.incidents": input.incidents.length,
			})
			return toSnapshot({ ...input, nowMs })
		})

		const buildDraft = Effect.fn("StatusPageSnapshotBuilder.buildDraft")(function* (
			orgId: OrgId,
			draft: StatusPageDraft,
			nowMs: number,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.status_page.components": draft.components.length,
			})
			const firstDay = lastDays(nowMs, STATUS_PAGE_HISTORY_DAYS)[0] ?? ""
			const monitorIds = uniqueMonitorIds(draft.components)
			const savedIds = Arr.dedupe(
				Arr.flatMap(draft.components, ({ savedId }) => (savedId === null ? [] : [savedId])),
			)
			const { daily, statuses, saved, kept } = yield* dbExecute((db) =>
				Effect.gen(function* () {
					yield* ensureMonitorsInOrg(db, orgId, monitorIds)
					const saved = yield* readSavedComponents(db, orgId, savedIds)
					const read = yield* readMonitorData(
						db,
						orgId,
						Arr.dedupe([...monitorIds, ...uniqueMonitorIds(saved)]),
						firstDay,
					)
					return { ...read, saved, kept: yield* readComponentDaily(db, orgId, savedIds, firstDay) }
				}),
			)
			const today = utcDay(nowMs)
			// What saving would keep (`keepComponentHistory`): another monitor counts from today.
			const histories = Arr.map(draft.components, (component, index) => {
				const row = Arr.findFirst(saved, ({ id }) => id === component.savedId)
				if (Option.isNone(row)) return { sinceDay: null, days: [] }
				const { id, monitorId, monitorSinceDay } = row.value
				const isChanged = monitorId !== component.monitorId
				const earlier = Arr.filter(kept, (day) => day.componentId === id)
				const own = Arr.filter(
					daily,
					(day) =>
						isChanged &&
						day.monitorId === monitorId &&
						day.day < today &&
						(monitorSinceDay === null || day.day >= monitorSinceDay),
				)
				const isFirst = monitorId === null && monitorSinceDay === null
				return {
					sinceDay: isChanged && !isFirst ? today : monitorSinceDay,
					days: Arr.map([...earlier, ...own], (day) => ({
						...day,
						componentId: draftComponentId(index),
					})),
				}
			})
			return toSnapshot({
				page: {
					...draft.page,
					id: DRAFT_PAGE_ID,
					orgKey: yield* statusPageOrgKey(orgId),
					breakGlassTokenSha256: null,
					passwordHash: null,
					revision: 0,
					customDomain: null,
				},
				components: Arr.map(draft.components, (component, index) => ({
					...component,
					id: draftComponentId(index),
					monitorSinceDay: histories[index]?.sinceDay ?? null,
					monitorStatus:
						component.monitorId === null ? null : (statuses.get(component.monitorId) ?? null),
				})),
				daily,
				componentDaily: Arr.flatMap(histories, (history) => history.days),
				incidents: [],
				updates: [],
				incidentComponents: [],
				nowMs,
			})
		})

		const probesSeenAt = Effect.fn("StatusPageSnapshotBuilder.probesSeenAt")(function* (
			nowMs: number,
			orgId?: OrgId,
		) {
			// The daily counters fold in every scheduled check; their PK (monitor, day) serves this
			// per enabled monitor. Heartbeat monitors are excluded: their misses are not probes.
			const [seen] = yield* dbExecute((db) =>
				db.run(
					PG.from(UptimeMonitorDaily, "d")
						.innerJoin(UptimeMonitors, "m", (d, m) =>
							d.monitorId.eq(m.id).and(d.orgId.eq(m.orgId)),
						)
						.select(($) => ({ at: PG.max($.lastCheckAt) }))
						.where(($) => [
							$.m.enabled.eq(true),
							$.m.kind.neq("heartbeat"),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(orgId), (orgId) => $.m.orgId.eq(orgId)),
							),
							PG.inList($.day, [utcDay(nowMs), utcDay(Num.subtract(nowMs, DAY_MS))]),
						]),
				),
			)
			return seen?.at ?? null
		})

		return { build, buildDraft, probesSeenAt }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
