/**
 * The Security Center's one read across every source: each source's reader, and the ranked list
 * the All findings page shows. A new source adds one reader, one row builder and one line in `list`.
 * The ai Worker has no `VcsSyncQueueProducer`, so dependencies read through `DependencyScanReader`,
 * which each app provides.
 */
import {
	type SecurityFindingEntry,
	type SecurityFindingSourceSummary,
	type SecurityFindingsListRequest,
	type SecurityFindingsListResponse,
	SecurityPostureDisabledError,
	type TenantContext,
} from "@maple/domain/http"
import { SECURITY_AREAS, type SecurityArea } from "@maple/domain/mcp-outputs"
import { advisoryKey, advisoryTargetOf } from "@maple/domain/runtime-advisories"
import { runtimePosture, type RuntimeProduct, runtimeProductOf } from "@maple/domain/runtime-posture"
import { attackStagesOf } from "@maple/domain/security-telemetry"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Order, String as Str } from "effect"
import type { CloudFindingStatus } from "@maple/domain/cloud-security"
import {
	affectedServicesOf,
	matchCloudTelemetry,
} from "@maple/backend/services/cloud-security/CloudSecurityReadService"
import { CloudSecurityStore } from "@maple/backend/services/cloud-security/CloudSecurityStore"
import {
	DependencyScanReader,
	FINDINGS_LIMIT,
} from "@maple/backend/services/dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "@maple/backend/services/device-security/DeviceSecurityService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SecurityAuditStore } from "@maple/backend/services/security-audit/SecurityAuditStore"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { RuntimeAdvisoryCatalog } from "./RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "./RuntimeReleaseCatalog"
import {
	type AreaGate,
	type AreaResult,
	codeArea,
	type CodeRead,
	type CodeTarget,
	dependencyArea,
	type DependencyRead,
	type DependencyReadOptions,
	EXPOSED_LIMIT,
	exposureArea,
	type ExposureRead,
	rankFindings,
	repositoryServicesOf,
	type RuntimeEntry,
	runtimeArea,
	type RuntimesRead,
	SEVERITY_RANK,
	type SecurityWindow,
	SOURCES_LIMIT,
	type SourcedFindingRow,
	type StatusFilter,
} from "./findings/rows"
import {
	CLOUD_READ_LIMIT,
	cloudArea,
	type CloudRead,
	devicesArea,
	type DevicesRead,
} from "./findings/rows-stored"

const DEFAULT_PAGE_LIMIT = 50
/** The window All findings reads exposure and runtimes over, as the MCP tool does by default. */
const TELEMETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** The cloud statuses a triage filter reads. */
export const cloudStatusesOf = (status: StatusFilter): ReadonlyArray<CloudFindingStatus> => {
	switch (status) {
		case "open":
			return ["active"]
		case "fixed":
			return ["resolved"]
		case "dismissed":
			return ["archived"]
		case "accepted_risk":
			return []
		case "all":
			return ["active", "archived", "resolved"]
	}
}

/** Logs a source that failed and reads it as unavailable: one source never fails the whole read. */
const unavailable =
	(what: string) =>
	(error: { readonly message: string }): Effect.Effect<AreaGate> =>
		Effect.logWarning("Security Center read failed", error).pipe(
			Effect.as<AreaGate>({ _tag: "unavailable", message: `Could not read ${what}: ${error.message}` }),
		)

export interface SecurityFindingsServiceApi {
	readonly readCode: (tenant: TenantContext) => Effect.Effect<CodeRead>
	readonly readDependencies: (
		tenant: TenantContext,
		options?: DependencyReadOptions,
	) => Effect.Effect<DependencyRead>
	readonly readExposure: (
		tenant: TenantContext,
		window: SecurityWindow,
	) => Effect.Effect<ExposureRead | AreaGate>
	readonly readRuntimes: (
		tenant: TenantContext,
		window: SecurityWindow,
	) => Effect.Effect<RuntimesRead | AreaGate>
	readonly readCloud: (
		tenant: TenantContext,
		statuses: ReadonlyArray<CloudFindingStatus>,
	) => Effect.Effect<CloudRead>
	readonly readDevices: (tenant: TenantContext) => Effect.Effect<DevicesRead>
	/** The All findings page: every source ranked together, behind the `securityPosture` rollout. */
	readonly list: (
		tenant: TenantContext,
		request: SecurityFindingsListRequest,
	) => Effect.Effect<SecurityFindingsListResponse, SecurityPostureDisabledError>
}

/** Matched against the title, resource, id and key, case-insensitively. */
const matchesSearch = (row: SourcedFindingRow, search: string): boolean => {
	const needle = Str.toLowerCase(Str.trim(search))
	return (
		needle === "" ||
		Arr.some([row.title, row.location, row.id, row.findingKey], (text) =>
			Str.includes(needle)(Str.toLowerCase(text)),
		)
	)
}

/** One row per key: a telemetry query can return a key twice (another status code); the first, freshest, wins. */
const dedupeByKey = (rows: ReadonlyArray<SourcedFindingRow>): ReadonlyArray<SourcedFindingRow> =>
	Arr.dedupeWith(rows, (a, b) => a.area === b.area && a.findingKey === b.findingKey)

const entryOf = (row: SourcedFindingRow): SecurityFindingEntry => ({
	source: row.area,
	findingKey: row.findingKey,
	severity: row.severity,
	title: row.title,
	resource: row.location,
	status: row.triage,
	detail: row.detail,
	services: row.services,
	firstSeenAt: row.firstSeenAt,
	lastSeenAt: row.lastSeenAt,
	link: row.link,
})

export class SecurityFindingsService extends Context.Service<
	SecurityFindingsService,
	SecurityFindingsServiceApi
>()("@maple/backend/services/security/SecurityFindingsService", {
	make: Effect.gen(function* () {
		const featureFlags = yield* OrganizationFeatureFlagsService
		const auditStore = yield* SecurityAuditStore
		const dependencyReader = yield* DependencyScanReader
		const warehouse = yield* WarehouseQueryService
		const releases = yield* RuntimeReleaseCatalog
		const advisoryCatalog = yield* RuntimeAdvisoryCatalog
		const cloudStore = yield* CloudSecurityStore
		const deviceSecurity = yield* DeviceSecurityService

		/** Every target with its findings and latest run. */
		const readCode = Effect.fn("SecurityFindingsService.readCode")(
			function* (tenant: TenantContext) {
				const flags = yield* featureFlags.flags(tenant.orgId)
				if (!flags.securityAudit) {
					return {
						_tag: "not_enabled",
						message: "The code security audit is not enabled for this organization.",
					} satisfies CodeRead
				}
				const store = auditStore.forOrg(tenant.orgId)
				const targets = yield* store.listTargets
				if (targets.length === 0) {
					return {
						_tag: "not_connected",
						message: "No repository is set up for the code audit (Security → Add target).",
					} satisfies CodeRead
				}
				const read = yield* Effect.forEach(
					targets,
					(target) =>
						Effect.all({
							findings: store.listFindings(target.id),
							runs: store.listRuns({ targetId: target.id, limit: 1 }),
						}).pipe(
							Effect.map(({ findings, runs }): CodeTarget => ({
								target,
								latestRun: runs[0],
								findings,
							})),
						),
					{ concurrency: 4 },
				)
				return { _tag: "read", targets: read } satisfies CodeRead
			},
			Effect.catch(unavailable("the code audit")),
		)

		const readDependencies = Effect.fn("SecurityFindingsService.readDependencies")(
			function* (tenant: TenantContext, options: DependencyReadOptions = {}) {
				const { repositories } = yield* dependencyReader.listRepositories(tenant)
				if (repositories.repositories.length === 0) {
					return {
						_tag: "not_connected",
						message:
							"No GitHub repository is connected, so no lockfile has been scanned (connect GitHub in Sources).",
					} satisfies DependencyRead
				}
				const findingId = options.findingId
				if (findingId !== undefined) {
					const found = yield* dependencyReader.getFinding(tenant, findingId)
					return {
						_tag: "read",
						repositories: repositories.repositories,
						findings: Option.toArray(Option.map(found, (hit) => hit.finding)),
						productionKnown: Option.match(found, {
							onNone: () => true,
							onSome: (hit) => hit.productionKnown,
						}),
						capped: false,
					} satisfies DependencyRead
				}
				const wanted =
					options.repository === undefined ? undefined : Str.toLowerCase(options.repository)
				const repository = Option.getOrUndefined(
					Arr.findFirst(
						repositories.repositories,
						(repo) => Str.toLowerCase(repo.fullName) === wanted,
					),
				)
				// An unknown repository has no findings; reading the org's would spend the cap on others.
				const findings =
					wanted !== undefined && repository === undefined
						? { findings: [], production: { available: true } }
						: yield* dependencyReader.listFindings(tenant, { repositoryId: repository?.id })
				return {
					_tag: "read",
					repositories: repositories.repositories,
					findings: findings.findings,
					productionKnown: findings.production.available,
					capped: findings.findings.length >= FINDINGS_LIMIT,
				} satisfies DependencyRead
			},
			Effect.catch(unavailable("dependency findings")),
		)

		const readExposure = Effect.fn("SecurityFindingsService.readExposure")(
			function* (tenant: TenantContext, window: SecurityWindow) {
				const params = { orgId: tenant.orgId, startTime: window.startTime, endTime: window.endTime }
				const [signatures, exposed, sources] = yield* Effect.all(
					[
						warehouse.compiledQuery(tenant, CH.compile(CH.scannerSignaturesQuery(), params), {
							profile: "aggregation",
							context: "mcpScannerSignatures",
						}),
						warehouse.compiledQuery(
							tenant,
							CH.compile(CH.scannerExposedQuery({ limit: EXPOSED_LIMIT }), params),
							{ profile: "aggregation", context: "mcpScannerExposed" },
						),
						warehouse.compiledQuery(
							tenant,
							CH.compile(CH.scannerSourcesQuery({ limit: SOURCES_LIMIT }), params),
							{ profile: "aggregation", context: "mcpScannerSources" },
						),
					],
					{ concurrency: 3 },
				)
				return {
					_tag: "read",
					signatures,
					exposed,
					sources: Arr.map(sources, (row) => ({ ...row, stages: attackStagesOf(row) })),
				} satisfies ExposureRead
			},
			Effect.catch(unavailable("scanner traffic")),
		)

		const readRuntimes = Effect.fn("SecurityFindingsService.readRuntimes")(
			function* (tenant: TenantContext, window: SecurityWindow) {
				const rows = yield* warehouse.compiledQuery(
					tenant,
					CH.compile(CH.runtimeVersionsQuery(), {
						orgId: tenant.orgId,
						startTime: window.startTime,
						endTime: window.endTime,
					}),
					{ profile: "aggregation", context: "mcpRuntimeVersions" },
				)
				const products = Arr.flatMap(rows, (row): ReadonlyArray<RuntimeProduct> => {
					const product = runtimeProductOf(row.runtimeName, row.sdkLanguage)
					return product === undefined || row.runtimeVersion === "" ? [] : [product]
				})
				// Busiest services first, so the read cap drops the quietest versions.
				const busiestFirst = Arr.sort(
					rows,
					Order.flip(Order.mapInput(Order.Number, (row: (typeof rows)[number]) => row.spans)),
				)
				const targets = Arr.flatMap(busiestFirst, (row) => {
					const target = advisoryTargetOf(row)
					return target === undefined ? [] : [target]
				})
				const [released, advisories] = yield* Effect.all(
					[releases.releases(products), advisoryCatalog.advisories(targets)],
					{ concurrency: 2 },
				)
				const entries = Arr.map(rows, (row): RuntimeEntry => {
					const target = advisoryTargetOf(row)
					const key = target === undefined ? undefined : advisoryKey(target)
					return {
						row,
						posture: runtimePosture(row, (product) => released[product]),
						advisories: key === undefined ? undefined : advisories.advisories[key],
						advisoryKey: key,
					}
				})
				return { _tag: "read", entries, skipped: advisories.skipped } satisfies RuntimesRead
			},
			Effect.catch(unavailable("runtimes")),
		)

		/** The worst findings of each status asked for, matched to the services whose telemetry carried them. */
		const readCloud = Effect.fn("SecurityFindingsService.readCloud")(
			function* (tenant: TenantContext, statuses: ReadonlyArray<CloudFindingStatus>) {
				const flags = yield* featureFlags.flags(tenant.orgId)
				if (!flags.cloudSecurity) {
					return {
						_tag: "not_enabled",
						message: "Cloud security is not enabled for this organization.",
					} satisfies CloudRead
				}
				const [states, pages] = yield* Effect.all(
					[
						cloudStore.orgServiceStates(tenant.orgId),
						Effect.forEach(
							statuses,
							(status) =>
								cloudStore.listFindings(
									tenant.orgId,
									{ status },
									{ limit: CLOUD_READ_LIMIT, offset: 0 },
								),
							{ concurrency: 3 },
						),
					],
					{ concurrency: 2 },
				)
				const rows = Arr.flatMap(pages, (page) => page.rows)
				if (states.length === 0 && rows.length === 0) {
					return {
						_tag: "not_connected",
						message:
							"No cloud account collects security findings (connect AWS or GCP with the security module in Integrations).",
					} satisfies CloudRead
				}
				const telemetry = yield* matchCloudTelemetry(warehouse, tenant, rows)
				yield* Effect.annotateCurrentSpan("maple.security.cloud_findings", rows.length)
				return {
					_tag: "read",
					findings: Arr.map(rows, (row) => ({
						row,
						services: affectedServicesOf(row, telemetry.matches),
					})),
					capped: Arr.some(pages, (page) => page.hasMore),
					telemetryMatched: telemetry.matched,
				} satisfies CloudRead
			},
			Effect.catch(unavailable("cloud findings")),
		)

		const readDevices = Effect.fn("SecurityFindingsService.readDevices")(
			function* (tenant: TenantContext) {
				const devices = yield* deviceSecurity.devices(tenant.orgId)
				if (devices.sources.length === 0) {
					return {
						_tag: "not_connected",
						message: "No device management tool is connected (connect Fleet in Integrations).",
					} satisfies DevicesRead
				}
				return { _tag: "read", devices } satisfies DevicesRead
			},
			Effect.catch(unavailable("device findings")),
		)

		const list = Effect.fn("SecurityFindingsService.list")(function* (
			tenant: TenantContext,
			request: SecurityFindingsListRequest,
		) {
			const flags = yield* featureFlags.flags(tenant.orgId)
			if (!flags.securityPosture) {
				return yield* new SecurityPostureDisabledError({
					message: "All findings is not enabled for this organization.",
				})
			}
			const status = request.status ?? "open"
			const wanted = new Set<SecurityArea>(request.sources ?? SECURITY_AREAS)
			const now = yield* Clock.currentTimeMillis
			const startMs = now - TELEMETRY_WINDOW_MS
			const window = {
				startTime: formatWarehouseDateTime(startMs),
				endTime: formatWarehouseDateTime(now),
			}
			const skip = Effect.undefined
			// Code findings borrow the dependency scanner's repository-to-service join, so they read it too.
			const [code, dependencies, exposure, runtimes, cloud, devices] = yield* Effect.all(
				[
					wanted.has("code") ? readCode(tenant) : skip,
					wanted.has("code") || wanted.has("dependencies") ? readDependencies(tenant) : skip,
					wanted.has("exposure") ? readExposure(tenant, window) : skip,
					wanted.has("runtimes") ? readRuntimes(tenant, window) : skip,
					wanted.has("cloud") ? readCloud(tenant, cloudStatusesOf(status)) : skip,
					wanted.has("devices") ? readDevices(tenant) : skip,
				],
				{ concurrency: "unbounded" },
			)
			// One result per source, in `SECURITY_AREAS` order.
			const results: ReadonlyArray<AreaResult> = Arr.filter(
				[
					code === undefined ? undefined : codeArea(code, repositoryServicesOf(dependencies)),
					dependencies === undefined || !wanted.has("dependencies")
						? undefined
						: dependencyArea(dependencies),
					exposure === undefined ? undefined : exposureArea(exposure),
					runtimes === undefined ? undefined : runtimeArea(runtimes),
					cloud === undefined ? undefined : cloudArea(cloud),
					devices === undefined ? undefined : devicesArea(devices),
				],
				(result) => result !== undefined,
			)
			const severity = request.severity
			const search = request.search ?? ""
			const matched = Arr.map(results, (result) =>
				dedupeByKey(
					Arr.filter(
						result.rows,
						(row) =>
							(status === "all" || row.triage === status) &&
							(severity === undefined ||
								SEVERITY_RANK[row.severity] <= SEVERITY_RANK[severity]) &&
							matchesSearch(row, search),
					),
				),
			)
			const ranked = rankFindings(Arr.flatten(matched))
			const limit = request.limit ?? DEFAULT_PAGE_LIMIT
			const offset = request.offset ?? 0
			const page = ranked.slice(offset, offset + limit)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.sources": results.length,
				"result.rowCount": ranked.length,
			})
			return {
				findings: Arr.map(page, entryOf),
				total: ranked.length,
				nextOffset: offset + page.length < ranked.length ? offset + page.length : null,
				sources: Arr.map(results, (result, i): SecurityFindingSourceSummary => ({
					source: result.area,
					state:
						result.state === "findings" || result.state === "clear"
							? (matched[i]?.length ?? 0) > 0
								? "findings"
								: "clear"
							: result.state,
					summary: result.summary,
					matched: matched[i]?.length ?? 0,
				})),
				window: { startTime: startMs, endTime: now },
			} satisfies SecurityFindingsListResponse
		})

		return {
			readCode,
			readDependencies,
			readExposure,
			readRuntimes,
			readCloud,
			readDevices,
			list,
		} satisfies SecurityFindingsServiceApi
	}),
}) {
	/** `DependencyScanReader`, `Database` and `Env` come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			OrganizationFeatureFlagsService.layer,
			SecurityAuditStore.layer,
			WarehouseQueryService.layer,
			RuntimeReleaseCatalog.layer,
			RuntimeAdvisoryCatalog.layer,
			CloudSecurityStore.layer,
			DeviceSecurityService.layer,
		]),
	)
}
