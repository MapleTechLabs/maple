// Seeds status pages, monitors and incidents for the status-pages tests.
import { DateTime, Number as Num, Effect, Ref, Schema, Array as Arr } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import {
	DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
	type StatusPageAutoIncidentTemplate,
} from "@maple/domain/status-page"
import { OrgId, StatusPageId } from "@maple/primitives"
import { DnsLookupError, type DnsTxtResolverApi } from "@maple/backend-platform/DnsTxtResolver"
import { executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import type { CloudflareCustomHostnames } from "./CloudflareCustomHostnames"

/** The Cloudflare test double with its handles. */
export type InMemoryCustomHostnames = Effect.Success<
	ReturnType<typeof CloudflareCustomHostnames.makeInMemory>
>

/** A DNS double: the TXT records published by name, and whether lookups fail. */
export const makeInMemoryDns = Effect.gen(function* () {
	const records = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<string>>>(new Map())
	const failing = yield* Ref.make(false)
	const api: DnsTxtResolverApi = {
		lookupTxt: (name) =>
			Effect.gen(function* () {
				if (yield* Ref.get(failing))
					return yield* new DnsLookupError({ recordName: name, message: "DNS lookup timed out" })
				return (yield* Ref.get(records)).get(name) ?? []
			}),
	}
	return {
		api,
		/** Adds a TXT value at the record's name, beside any already there. */
		publish: (record: { readonly name: string; readonly value: string }) =>
			Ref.update(
				records,
				(map) => new Map([...map, [record.name, [...(map.get(record.name) ?? []), record.value]]]),
			),
		/** Removes every TXT value at `name`. */
		unpublish: (name: string) =>
			Ref.update(records, (map) => new Map(Arr.filter([...map], ([key]) => key !== name))),
		setFailing: (value: boolean) => Ref.set(failing, value),
	}
})
export type InMemoryDns = Effect.Success<typeof makeInMemoryDns>

export const ORG = Schema.decodeSync(OrgId)("org_status_pages")
export const OTHER_ORG = Schema.decodeSync(OrgId)("org_status_pages_other")
export const USER = "user_status_pages"
/** 2026-10-28T12:00:00Z */
export const NOW = Date.UTC(2026, 9, 28, 12)
export const DAY_MS = 86_400_000

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
const sql = (testDb: TestDb, text: string, params: unknown[]) =>
	Effect.promise(() => executeSql(testDb, text, params))

export const newPageId = () => StatusPageId.make(SecureRandom.uuidV4Unsafe())

export const seedPage = (
	testDb: TestDb,
	input: {
		readonly id: StatusPageId
		readonly slug: string
		readonly autoIncidents?: "off" | "draft" | "publish"
		readonly autoIncidentTemplate?: StatusPageAutoIncidentTemplate
		readonly breakGlass?: boolean
		readonly revision?: number
		readonly publishedRevision?: number
		readonly publishedAt?: number | null
		readonly publishAttemptedAt?: number | null
		readonly draft?: boolean
		readonly visibility?: "public" | "password" | "internal"
		readonly passwordHash?: string | null
		readonly orgId?: OrgId
	},
) =>
	sql(
		testDb,
		`INSERT INTO status_pages (id, org_id, name, slug, auto_incidents, break_glass_token_sha256,
			revision, published_revision, published_at, created_by, created_at, updated_at, publish_attempted_at, draft,
			visibility, password_hash, auto_incident_template)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, $15, $16)`,
		[
			input.id,
			input.orgId ?? ORG,
			`Page ${input.slug}`,
			input.slug,
			input.autoIncidents ?? "off",
			input.breakGlass === true ? "token-hash" : null,
			input.revision ?? 1,
			input.publishedRevision ?? 0,
			input.publishedAt === undefined || input.publishedAt === null ? null : iso(input.publishedAt),
			USER,
			iso(Num.subtract(NOW, DAY_MS)),
			input.publishAttemptedAt === undefined || input.publishAttemptedAt === null
				? null
				: iso(input.publishAttemptedAt),
			input.draft ?? false,
			input.visibility ?? "public",
			input.passwordHash ?? null,
			encodeJson(input.autoIncidentTemplate ?? DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE),
		],
	)

export const seedMonitor = (
	testDb: TestDb,
	input: {
		readonly id: string
		readonly status: string
		readonly alertRuleId?: string | null
		readonly kind?: "http" | "heartbeat"
		readonly enabled?: boolean
		readonly orgId?: string
	},
) =>
	sql(
		testDb,
		`INSERT INTO uptime_monitors (id, org_id, name, kind, config_json, alert_rule_id, created_by, created_at, updated_at, enabled)
		 VALUES ($1, $2, 'Monitor', $7, $3, $4, $5, $6, $6, $8)`,
		[
			input.id,
			input.orgId ?? ORG,
			encodeJson({
				_tag: "http",
				url: "https://example.com/health",
				method: "GET",
				headers: {},
				assertions: [],
				timeoutMs: 5000,
			}),
			input.alertRuleId ?? null,
			USER,
			iso(Num.subtract(NOW, DAY_MS)),
			input.kind ?? "http",
			input.enabled ?? true,
		],
	).pipe(
		Effect.andThen(
			sql(
				testDb,
				`INSERT INTO uptime_monitor_states (monitor_id, org_id, status, recent_json, updated_at)
				 VALUES ($1, $2, $3, '[]', $4)`,
				[input.id, input.orgId ?? ORG, input.status, iso(NOW)],
			),
		),
	)

export const seedDaily = (
	testDb: TestDb,
	input: {
		readonly monitorId: string
		readonly day: string
		readonly checks: number
		readonly failures: number
		readonly downChecks: number
		readonly lastCheckAt: number
		readonly orgId?: string
	},
) =>
	sql(
		testDb,
		`INSERT INTO uptime_monitor_daily (monitor_id, day, org_id, checks, failures, down_checks, last_check_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		[
			input.monitorId,
			input.day,
			input.orgId ?? ORG,
			input.checks,
			input.failures,
			input.downChecks,
			iso(input.lastCheckAt),
		],
	)

export const seedComponent = (
	testDb: TestDb,
	input: {
		readonly id: string
		readonly pageId: string
		readonly name: string
		readonly position: number
		readonly monitorId?: string | null
		readonly manualStatus?: string | null
		readonly showUptime?: boolean
	},
) =>
	sql(
		testDb,
		`INSERT INTO status_page_components (id, org_id, page_id, name, position, monitor_id, manual_status,
			show_uptime, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
		[
			input.id,
			ORG,
			input.pageId,
			input.name,
			input.position,
			input.monitorId ?? null,
			input.manualStatus ?? null,
			input.showUptime ?? true,
			iso(Num.subtract(NOW, DAY_MS)),
		],
	)

export const seedIncident = (
	testDb: TestDb,
	input: {
		readonly id: string
		readonly pageId: string
		readonly title: string
		readonly kind?: "incident" | "maintenance"
		readonly impact?: string
		readonly status: string
		readonly published?: boolean
		readonly startedAt: number
		readonly resolvedAt?: number | null
		readonly scheduledStart?: number | null
		readonly scheduledEnd?: number | null
		readonly componentIds?: ReadonlyArray<string>
		readonly alertIncidentId?: string | null
		readonly autoComplete?: boolean
		/** Who posted its first update; Maple itself for one an alert opened. */
		readonly updateSource?: "auto" | "dashboard"
	},
) =>
	sql(
		testDb,
		`INSERT INTO status_page_incidents (id, org_id, page_id, kind, title, impact, status, published,
			scheduled_end, started_at, resolved_at, created_at, updated_at, alert_incident_id, scheduled_start,
			auto_complete)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $10, $10, $12, $13, $14)`,
		[
			input.id,
			ORG,
			input.pageId,
			input.kind ?? "incident",
			input.title,
			input.impact ?? "major",
			input.status,
			input.published ?? true,
			input.scheduledEnd === undefined || input.scheduledEnd === null ? null : iso(input.scheduledEnd),
			iso(input.startedAt),
			input.resolvedAt === undefined || input.resolvedAt === null ? null : iso(input.resolvedAt),
			input.alertIncidentId ?? null,
			input.scheduledStart === undefined || input.scheduledStart === null
				? null
				: iso(input.scheduledStart),
			input.autoComplete ?? true,
		],
	).pipe(
		Effect.andThen(
			Effect.forEach(
				input.componentIds ?? [],
				(componentId) =>
					sql(
						testDb,
						`INSERT INTO status_page_incident_components (incident_id, component_id, org_id) VALUES ($1, $2, $3)`,
						[input.id, componentId, ORG],
					),
				{ discard: true },
			),
		),
		Effect.andThen(
			sql(
				testDb,
				`INSERT INTO status_page_incident_updates (id, org_id, incident_id, status, body, source, created_at)
				 VALUES ($1, $2, $3, $4, $5, $7, $6)`,
				[
					SecureRandom.uuidV4Unsafe(),
					ORG,
					input.id,
					input.status,
					`${input.title} update`,
					iso(input.startedAt),
					input.updateSource ??
						(input.alertIncidentId === undefined || input.alertIncidentId === null
							? "dashboard"
							: "auto"),
				],
			),
		),
	)

export const readPage = (testDb: TestDb, pageId: string) =>
	Effect.promise(() =>
		queryFirstRow<{
			revision: string
			published_revision: string
			published_at: string | null
			published_hash: string | null
			last_publish_error: string | null
			publish_attempted_at: string | null
		}>(
			testDb,
			`SELECT revision::text, published_revision::text, published_at::text, published_hash, last_publish_error,
				publish_attempted_at::text
			 FROM status_pages WHERE id = $1`,
			[pageId],
		),
	)

/** Rows in the page, component and edge-cleanup tables, to show a read wrote nothing. */
export const tableCounts = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ pages: number; components: number; cleanups: number }>(
			testDb,
			`SELECT (SELECT count(*) FROM status_pages)::int AS pages,
				(SELECT count(*) FROM status_page_components)::int AS components,
				(SELECT count(*) FROM status_page_cleanups)::int AS cleanups`,
			[],
		),
	)

export const bumpRevision = (testDb: TestDb, pageId: string) =>
	sql(testDb, `UPDATE status_pages SET revision = revision + 1 WHERE id = $1`, [pageId])

/** Queues an edge cleanup row, as `outbox.ts` would. */
export const seedCleanup = (
	testDb: TestDb,
	input: {
		readonly pageId: string
		readonly slug: string | null
		readonly deleteSnapshot: boolean
		readonly at: number
		readonly hostname?: string
		readonly cloudflareHostnameId?: string
		readonly cloudflareRouteId?: string
	},
) =>
	sql(
		testDb,
		`INSERT INTO status_page_cleanups (id, org_id, page_id, slug, delete_snapshot, created_at,
			hostname, cloudflare_hostname_id, cloudflare_route_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		[
			SecureRandom.uuidV4Unsafe(),
			ORG,
			input.pageId,
			input.slug,
			input.deleteSnapshot,
			iso(input.at),
			input.hostname ?? null,
			input.cloudflareHostnameId ?? null,
			input.cloudflareRouteId ?? null,
		],
	)

/** A custom domain row, as the custom domains service would leave it. */
export const seedCustomDomain = (
	testDb: TestDb,
	input: {
		readonly pageId: string
		readonly hostname: string
		readonly status: "pending_dns" | "pending_ssl" | "active" | "failed"
		readonly cloudflareHostnameId?: string | null
		readonly cloudflareRouteId?: string | null
		readonly lastCheckedAt?: number | null
		readonly createdAt?: number
	},
) =>
	sql(
		testDb,
		`INSERT INTO status_page_custom_domains (page_id, org_id, hostname, status, cloudflare_hostname_id,
			cloudflare_route_id, last_checked_at, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
		[
			input.pageId,
			ORG,
			input.hostname,
			input.status,
			input.cloudflareHostnameId ?? null,
			input.cloudflareRouteId ?? null,
			input.lastCheckedAt === undefined || input.lastCheckedAt === null
				? null
				: iso(input.lastCheckedAt),
			iso(input.createdAt ?? Num.subtract(NOW, DAY_MS)),
		],
	)

export const cleanupRows = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{ page_id: string; slug: string }>(
			`SELECT page_id, slug FROM status_page_cleanups ORDER BY created_at`,
		),
	).pipe(Effect.map((result) => result.rows))

/** An alert incident row, for auto-incident repair. */
export const seedAlertIncident = (
	testDb: TestDb,
	input: {
		readonly id: string
		readonly status: string
		readonly ruleId?: string
		readonly firstTriggeredAt?: number
	},
) =>
	sql(
		testDb,
		`INSERT INTO alert_incidents (id, org_id, rule_id, incident_key, rule_name, signal_type, severity, status,
			comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key, created_at, updated_at)
		 VALUES ($1, $2, $3, $1, 'Uptime', 'uptime', 'critical', $4, 'gt', 0, $5, $5, $6, $1, $5, $5)`,
		[
			input.id,
			ORG,
			input.ruleId ?? SecureRandom.uuidV4Unsafe(),
			input.status,
			iso(input.firstTriggeredAt ?? Num.subtract(NOW, DAY_MS)),
			input.status === "resolved" ? iso(Num.subtract(NOW, 60_000)) : null,
		],
	)
