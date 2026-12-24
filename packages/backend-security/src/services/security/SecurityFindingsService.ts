/**
 * The Security Center's one read across every source: each source's reader, and the ranked list
 * the All findings page shows. A new source adds one reader, one row builder and one line in `list`.
 * The ai Worker has no `VcsSyncQueueProducer`, so dependencies read through `DependencyScanReader`,
 * which each app provides.
 */
import { SecurityProductAccess } from "@maple/backend-security/security/SecurityProductAccess"
import {
	type SecurityFindingEntry,
	type SecurityFindingPolicy,
	SecurityFindingNotFoundError,
	SecurityFindingOwnerInvalidError,
	SecurityFindingPolicyInvalidError,
	type SecurityFindingSourceSummary,
	type SecurityFindingsListRequest,
	type SecurityFindingsListResponse,
	type SecurityFindingOwnersResponse,
	type SecurityFindingTrackingRequest,
	type SecurityFindingTrackingResponse,
	SecurityFindingTrackingPersistenceError,
	SecurityPostureDisabledError,
	type TenantContext,
} from "@maple/domain/http"
import { SECURITY_AREAS, type SecurityArea } from "@maple/domain/security-findings"
import { advisoryKey, advisoryTargetOf } from "@maple/domain/runtime-advisories"
import { runtimePosture, type RuntimeProduct, runtimeProductOf } from "@maple/domain/runtime-posture"
import { attackStagesOf } from "@maple/domain/security-telemetry"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	String as Str,
} from "effect"
import type { CloudFindingStatus } from "@maple/domain/cloud-security"
import { UserId } from "@maple/primitives"
import {
	affectedServicesOf,
	matchCloudTelemetry,
} from "@maple/backend-security/cloud-security/CloudSecurityReadService"
import { CloudSecurityStore } from "@maple/backend-security/cloud-security/CloudSecurityStore"
import {
	DependencyScanReader,
	FINDINGS_LIMIT,
} from "@maple/backend-security/dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "@maple/backend-security/device-security/DeviceSecurityService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { SecurityAuditStore } from "@maple/backend-security/security-audit/SecurityAuditStore"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { RuntimeAdvisoryCatalog } from "./RuntimeAdvisoryCatalog"
import { dueOf, isOverdue } from "@maple/domain/security-finding-due"
import {
	DEFAULT_SECURITY_FINDING_POLICY,
	SecurityFindingTrackingStore,
	securityFindingPolicyOf,
	type FindingRef,
	type TrackedFinding,
	trackingKey,
} from "./SecurityFindingTrackingStore"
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
const TELEMETRY_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)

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
	/** Fails unless the org has the security product (`SecurityProductAccess`). */
	readonly requirePosture: (tenant: TenantContext) => Effect.Effect<void, SecurityPostureDisabledError>
	readonly list: (
		tenant: TenantContext,
		request: SecurityFindingsListRequest,
	) => Effect.Effect<
		SecurityFindingsListResponse,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError
	>
	/** `list`, with the tracking rows it read, so a caller needs no second read. */
	readonly listWithTracking: (
		tenant: TenantContext,
		request: SecurityFindingsListRequest,
	) => Effect.Effect<
		{
			readonly read: SecurityFindingsListResponse
			readonly tracked: ReadonlyMap<string, TrackedFinding>
		},
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError
	>
	/** One finding by its exact (source, key), any status. */
	readonly findingOf: (
		tenant: TenantContext,
		ref: FindingRef,
	) => Effect.Effect<
		SecurityFindingEntry,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError | SecurityFindingNotFoundError
	>
	/**
	 * The overdue open findings not yet noticed for their current due date, most severe first,
	 * at most `limit`: notified ones drop out, so a backlog drains over runs.
	 */
	readonly overdueToNotify: (
		tenant: TenantContext,
		limit: number,
	) => Effect.Effect<
		ReadonlyArray<SecurityFindingEntry>,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError
	>
	/** Sets a finding's owner or due date, behind the same rollout. */
	readonly setTracking: (
		tenant: TenantContext,
		request: SecurityFindingTrackingRequest,
	) => Effect.Effect<
		SecurityFindingTrackingResponse,
		| SecurityPostureDisabledError
		| SecurityFindingTrackingPersistenceError
		| SecurityFindingOwnerInvalidError
		| SecurityFindingNotFoundError
	>
	/** The org's members, who can own findings; none on a deployment without a member directory. */
	readonly owners: (
		tenant: TenantContext,
	) => Effect.Effect<
		SecurityFindingOwnersResponse,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError
	>
	readonly policy: (
		tenant: TenantContext,
	) => Effect.Effect<
		SecurityFindingPolicy,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError
	>
	readonly updatePolicy: (
		tenant: TenantContext,
		policy: SecurityFindingPolicy,
	) => Effect.Effect<
		SecurityFindingPolicy,
		| SecurityPostureDisabledError
		| SecurityFindingTrackingPersistenceError
		| SecurityFindingPolicyInvalidError
	>
}

/** What triage adds to a row: its owner, due date and whether it is past it. */
interface Triage {
	readonly owner: SecurityFindingEntry["owner"]
	readonly due: SecurityFindingEntry["due"]
	readonly overdue: boolean
	readonly ticket: SecurityFindingEntry["ticket"]
	/** The due date the last overdue notice was sent for. */
	readonly notifiedDueAt: number | null
}

/** Filters only internal reads use. */
interface InternalFilter {
	/** Exactly this key, unlike the substring `search`. */
	readonly findingKey?: string
	/** Drops findings already noticed for their current due date. */
	readonly unnotified?: boolean
}

/** A dependency finding's key ends in its advisory id. */
const advisoryOfKey = (findingKey: string | undefined): string | undefined =>
	Option.getOrUndefined(
		Option.flatMap(Option.fromUndefinedOr(findingKey), (key) => Arr.last(Str.split(":")(key))),
	)

/** The finding's Linear issue, from its tracking row. */
export const ticketOf = (tracked: TrackedFinding | undefined): SecurityFindingEntry["ticket"] => {
	const row = tracked?.row
	if (row === undefined || row.ticketProvider !== "linear") return null
	if (row.ticketIdentifier === null || row.ticketUrl === null) return null
	return {
		provider: "linear",
		identifier: row.ticketIdentifier,
		url: row.ticketUrl,
		state: row.ticketState,
	}
}

const ownerOf = (tracked: TrackedFinding | undefined): SecurityFindingEntry["owner"] =>
	tracked?.row.ownerActorId == null
		? null
		: { actorId: tracked.row.ownerActorId, userId: tracked.ownerUserId }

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

const entryOf = (row: SourcedFindingRow, triage: Triage): SecurityFindingEntry => ({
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
	owner: triage.owner,
	due: triage.due,
	overdue: triage.overdue,
	ticket: triage.ticket,
})

class SecurityFindingSources extends Context.Service<SecurityFindingSources>()(
	"@maple/backend/services/SecurityFindingSources",
	{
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
							unscannedServices: [],
							capped: false,
						} satisfies DependencyRead
					}
					const wanted = Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(options.repository), Str.toLowerCase),
					)
					const repository = Option.getOrUndefined(
						Arr.findFirst(
							repositories.repositories,
							(repo) => Str.toLowerCase(repo.fullName) === wanted,
						),
					)
					const scope = { repositoryId: repository?.id, advisoryId: options.advisoryId }
					// An unknown repository has no findings; reading the org's would spend the cap on others.
					const findings =
						wanted !== undefined && repository === undefined
							? { findings: [], production: { available: true }, unscannedServices: [] }
							: yield* dependencyReader.listFindings(tenant, scope)
					const capped = findings.findings.length >= FINDINGS_LIMIT
					// Open findings fill the cap first, so a settled state is read apart from them.
					const settled = options.status
					const rows =
						!capped || settled === undefined || settled === "all" || settled === "open"
							? findings.findings
							: [
									...Arr.filter(findings.findings, (finding) => finding.status !== settled),
									...(yield* dependencyReader.listFindings(tenant, {
										...scope,
										status: settled,
									})).findings,
								]
					return {
						_tag: "read",
						repositories: repositories.repositories,
						findings: rows,
						productionKnown: findings.production.available,
						unscannedServices: findings.unscannedServices,
						capped,
					} satisfies DependencyRead
				},
				Effect.catch(unavailable("dependency findings")),
			)

			const readExposure = Effect.fn("SecurityFindingsService.readExposure")(
				function* (tenant: TenantContext, window: SecurityWindow) {
					const params = {
						orgId: tenant.orgId,
						startTime: window.startTime,
						endTime: window.endTime,
					}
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
						const key = Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(target), advisoryKey),
						)
						return {
							row,
							posture: runtimePosture(row, (product) => released[product]),
							advisories: Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(key), (key) => advisories.advisories[key]),
							),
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
							message:
								"No device management tool is connected (connect Fleet in Integrations).",
						} satisfies DevicesRead
					}
					return { _tag: "read", devices } satisfies DevicesRead
				},
				Effect.catch(unavailable("device findings")),
			)

			return { readCode, readDependencies, readExposure, readRuntimes, readCloud, readDevices }
		}),
	},
) {}

export class SecurityFindingsService extends Context.Service<
	SecurityFindingsService,
	SecurityFindingsServiceApi
>()("@maple/backend/services/security/SecurityFindingsService", {
	make: Effect.gen(function* () {
		const { readCode, readDependencies, readExposure, readRuntimes, readCloud, readDevices } =
			yield* SecurityFindingSources.make
		const securityProduct = yield* SecurityProductAccess
		const tracking = yield* SecurityFindingTrackingStore
		const actors = yield* ErrorActorsService
		const orgMembers = yield* OrgMembersService

		const requirePosture = Effect.fn("SecurityFindingsService.requirePosture")(function* (
			tenant: TenantContext,
		) {
			if (!(yield* securityProduct.enabled(tenant.orgId))) {
				return yield* new SecurityPostureDisabledError({
					message: "All findings is not enabled for this organization.",
				})
			}
		})

		/** Every matching row ranked, with its triage; `list` pages it. */
		const rank = Effect.fn("SecurityFindingsService.rank")(function* (
			tenant: TenantContext,
			request: SecurityFindingsListRequest,
			internal: InternalFilter = {},
		) {
			const status = request.status ?? "open"
			const wanted = new Set<SecurityArea>(request.sources ?? SECURITY_AREAS)
			const now = yield* Clock.currentTimeMillis
			const startMs = Num.subtract(now, TELEMETRY_WINDOW_MS)
			const window = {
				startTime: formatWarehouseDateTime(startMs),
				endTime: formatWarehouseDateTime(now),
			}
			const skip = Effect.undefined
			// Code findings borrow the dependency scanner's repository-to-service join, so they read it too.
			const [[tracked, policyRow], [code, dependencies, exposure, runtimes, cloud, devices]] =
				yield* Effect.all(
					[
						Effect.all([tracking.listTracked(tenant.orgId), tracking.policy(tenant.orgId)], {
							concurrency: 2,
						}),
						Effect.all(
							[
								wanted.has("code") ? readCode(tenant) : skip,
								wanted.has("code") || wanted.has("dependencies")
									? readDependencies(tenant, {
											status,
											advisoryId: wanted.has("code")
												? undefined
												: advisoryOfKey(internal.findingKey),
										})
									: skip,
								wanted.has("exposure") ? readExposure(tenant, window) : skip,
								wanted.has("runtimes") ? readRuntimes(tenant, window) : skip,
								wanted.has("cloud") ? readCloud(tenant, cloudStatusesOf(status)) : skip,
								wanted.has("devices") ? readDevices(tenant) : skip,
							],
							{ concurrency: "unbounded" },
						),
					],
					{ concurrency: 2 },
				)
			const dueDays = securityFindingPolicyOf(policyRow).dueDays
			const triageOf = (row: SourcedFindingRow): Triage => {
				const entry = tracked.get(trackingKey({ source: row.area, findingKey: row.findingKey }))
				const due = dueOf(row, entry?.row.dueAt ?? null, dueDays)
				return {
					owner: ownerOf(entry),
					due,
					overdue: isOverdue(row.triage, due, now),
					ticket: ticketOf(entry),
					notifiedDueAt: entry?.row.overdueNotifiedDueAt ?? null,
				}
			}
			const ownerFilter = request.owner
			const matchesOwner = (triage: Triage): boolean => {
				if (ownerFilter === undefined) return true
				if (ownerFilter === "unassigned") return triage.owner === null
				const userId = ownerFilter === "mine" ? tenant.userId : ownerFilter
				return triage.owner?.userId === userId
			}
			const matchesTriage = (row: SourcedFindingRow): boolean => {
				if (ownerFilter === undefined && request.overdue !== true && internal.unnotified !== true)
					return true
				const triage = triageOf(row)
				return (
					matchesOwner(triage) &&
					(request.overdue !== true || triage.overdue) &&
					(internal.unnotified !== true ||
						(triage.due !== null && triage.notifiedDueAt !== triage.due.at))
				)
			}
			// One result per source, in `SECURITY_AREAS` order.
			const results: ReadonlyArray<AreaResult> = Arr.filter(
				[
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(code), (code) =>
							codeArea(code, repositoryServicesOf(dependencies)),
						),
					),
					dependencies === undefined || !wanted.has("dependencies")
						? undefined
						: dependencyArea(dependencies),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(exposure), exposureArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(runtimes), runtimeArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(cloud), cloudArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(devices), devicesArea)),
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
							(internal.findingKey === undefined || row.findingKey === internal.findingKey) &&
							matchesSearch(row, search) &&
							matchesTriage(row),
					),
				),
			)
			const ranked = rankFindings(Arr.flatten(matched))
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.sources": results.length,
				"result.rowCount": ranked.length,
			})
			return { ranked, triageOf, results, matched, startMs, now, tracked }
		})

		const listWithTracking = Effect.fn("SecurityFindingsService.listWithTracking")(function* (
			tenant: TenantContext,
			request: SecurityFindingsListRequest,
		) {
			yield* requirePosture(tenant)
			const { ranked, triageOf, results, matched, startMs, now, tracked } = yield* rank(tenant, request)
			const limit = request.limit ?? DEFAULT_PAGE_LIMIT
			const offset = request.offset ?? 0
			const page = ranked.slice(offset, Num.sum(offset, limit))
			const read = {
				findings: Arr.map(page, (row) => entryOf(row, triageOf(row))),
				total: ranked.length,
				nextOffset:
					Num.sum(offset, page.length) < ranked.length ? Num.sum(offset, page.length) : null,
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
			return { read, tracked }
		})

		const list = (tenant: TenantContext, request: SecurityFindingsListRequest) =>
			Effect.map(listWithTracking(tenant, request), ({ read }) => read)

		const findingOf = Effect.fn("SecurityFindingsService.findingOf")(function* (
			tenant: TenantContext,
			ref: FindingRef,
		) {
			yield* requirePosture(tenant)
			const { ranked, triageOf } = yield* rank(
				tenant,
				{ sources: [ref.source], status: "all" },
				{ findingKey: ref.findingKey },
			)
			const row = ranked[0]
			if (row === undefined) {
				return yield* new SecurityFindingNotFoundError({
					message: "This finding is no longer in Security. Refresh the list.",
				})
			}
			return entryOf(row, triageOf(row))
		})

		const overdueToNotify = Effect.fn("SecurityFindingsService.overdueToNotify")(function* (
			tenant: TenantContext,
			limit: number,
		) {
			yield* requirePosture(tenant)
			const { ranked, triageOf } = yield* rank(
				tenant,
				{ status: "open", overdue: true },
				{ unnotified: true },
			)
			return Arr.map(Arr.take(ranked, limit), (row) => entryOf(row, triageOf(row)))
		})

		/**
		 * A member's actor. With a member directory the owner must be in it; without one, only the
		 * caller or a user who already has an actor in this org can own a finding.
		 */
		const ownerActorOf = Effect.fn("SecurityFindingsService.ownerActorOf")(function* (
			tenant: TenantContext,
			userId: UserId,
		) {
			const directory = yield* orgMembers.resolveMembers(tenant.orgId, [userId]).pipe(
				Effect.as(true),
				Effect.catchTags({
					"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () => Effect.succeed(false),
					"@maple/http/errors/AlertRecipientSelectionError": () =>
						Effect.fail(
							new SecurityFindingOwnerInvalidError({
								message: "The owner is not a member of this organization.",
							}),
						),
					"@maple/http/errors/AlertMemberDirectoryUnavailableError": (cause) =>
						Effect.fail(
							new SecurityFindingTrackingPersistenceError({
								message: "Could not check the owner",
								cause,
							}),
						),
				}),
			)
			if (!directory && userId !== tenant.userId) {
				const existing = yield* tracking.userActor(tenant.orgId, userId)
				if (existing === undefined) {
					return yield* new SecurityFindingOwnerInvalidError({
						message: "The owner is not a member of this organization.",
					})
				}
				return existing
			}
			const actor = yield* actors.ensureUserActor(tenant.orgId, userId).pipe(
				Effect.mapError(
					(cause) =>
						new SecurityFindingTrackingPersistenceError({
							message: "Could not save the owner",
							cause,
						}),
				),
			)
			return actor.id
		})

		const setTracking = Effect.fn("SecurityFindingsService.setTracking")(function* (
			tenant: TenantContext,
			request: SecurityFindingTrackingRequest,
		) {
			yield* requirePosture(tenant)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.source": request.source,
			})
			// Only findings the list knows get a row, so junk keys never pile up.
			yield* findingOf(tenant, { source: request.source, findingKey: request.findingKey })
			const owner = request.owner
			const ownerActorId =
				owner === undefined ? undefined : owner === null ? null : yield* ownerActorOf(tenant, owner)
			const saved = yield* tracking.patch(
				tenant.orgId,
				{ source: request.source, findingKey: request.findingKey },
				{
					...Option.match(Option.fromUndefinedOr(ownerActorId), {
						onNone: () => undefined,
						onSome: (ownerActorId) => ({ ownerActorId }),
					}),
					...Option.match(Option.fromUndefinedOr(request.dueAt), {
						onNone: () => undefined,
						onSome: (dueAt) => ({ dueAt }),
					}),
				},
				tenant.userId,
			)
			return {
				source: saved.row.source,
				findingKey: saved.row.findingKey,
				owner: ownerOf(saved),
				dueAt: saved.row.dueAt,
			} satisfies SecurityFindingTrackingResponse
		})

		const owners = Effect.fn("SecurityFindingsService.owners")(function* (tenant: TenantContext) {
			yield* requirePosture(tenant)
			const members = yield* orgMembers.listMembers(tenant.orgId).pipe(
				Effect.catchTags({
					"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () => Effect.succeed([]),
					"@maple/http/errors/AlertMemberDirectoryUnavailableError": (cause) =>
						Effect.fail(
							new SecurityFindingTrackingPersistenceError({
								message: "Could not read the members",
								cause,
							}),
						),
				}),
			)
			return {
				owners: Arr.map(members, (member) => ({
					userId: UserId.make(member.userId),
					name: member.name,
					email: member.email,
				})),
			} satisfies SecurityFindingOwnersResponse
		})

		const policy = Effect.fn("SecurityFindingsService.policy")(function* (tenant: TenantContext) {
			yield* requirePosture(tenant)
			const row = yield* tracking.policy(tenant.orgId)
			return row === undefined ? DEFAULT_SECURITY_FINDING_POLICY : securityFindingPolicyOf(row)
		})

		const updatePolicy = Effect.fn("SecurityFindingsService.updatePolicy")(function* (
			tenant: TenantContext,
			next: SecurityFindingPolicy,
		) {
			yield* requirePosture(tenant)
			const wanted = Arr.dedupe(next.overdueDestinationIds)
			const own = yield* tracking.ownDestinations(tenant.orgId, wanted)
			if (own.length !== wanted.length) {
				return yield* new SecurityFindingPolicyInvalidError({
					message: "An overdue notice destination is not one of this organization's.",
				})
			}
			return yield* tracking.putPolicy(
				tenant.orgId,
				{ dueDays: next.dueDays, overdueDestinationIds: wanted },
				tenant.userId,
			)
		})

		return {
			readCode,
			readDependencies,
			readExposure,
			readRuntimes,
			readCloud,
			readDevices,
			list,
			listWithTracking,
			requirePosture,
			findingOf,
			overdueToNotify,
			setTracking,
			owners,
			policy,
			updatePolicy,
		} satisfies SecurityFindingsServiceApi
	}),
}) {
	/** `DependencyScanReader`, `OrganizationFeatureFlagsService`, `Database` and `Env` come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			SecurityProductAccess.layer,
			SecurityAuditStore.layer,
			WarehouseQueryService.layer,
			RuntimeReleaseCatalog.layer,
			RuntimeAdvisoryCatalog.layer,
			CloudSecurityStore.layer,
			DeviceSecurityService.layer,
			SecurityFindingTrackingStore.layer,
			ErrorActorsService.layer,
			OrgMembersService.layer,
		]),
	)
}
