import {
	COMPLIANCE_COVERAGE_KEYS,
	COMPLIANCE_FRAMEWORKS,
	COVERAGE_LABELS,
	READ_SOURCE_OF_COVERAGE,
	type ComplianceCoverageKey,
	type ComplianceFrameworkId,
	type ComplianceReadSource,
	type ComplianceSignals,
	type ControlEvaluation,
	type FailureCount,
	type FindingSignal,
	type PassedCheckSignal,
	cisEvidenceOf,
	evaluateFramework,
	failureCountsOf,
	frameworkOf,
	tallyOf,
} from "@maple/domain/compliance"
import {
	ComplianceControlResult,
	ComplianceControlsResponse,
	ComplianceCoverage,
	ComplianceDisabledError,
	ComplianceFindingEvidence,
	ComplianceFrameworkSummary,
	CompliancePassedCheck,
	CompliancePersistenceError,
	ComplianceSummaryResponse,
	type TenantContext,
} from "@maple/domain/http"
import {
	AlertDestinations,
	AlertRules,
	DependencyFindings,
	DependencyScans,
	DevicePolicyFindings,
	DeviceVulnerabilityFindings,
	FleetConnections,
	OrgSsoConnections,
	SecurityAuditFindings,
	SecurityAuditTargets,
	VcsInstallations,
	VcsRepositories,
} from "@maple/db/tables"
import { type RuntimeProduct, runtimePosture, runtimeProductOf } from "@maple/domain/runtime-posture"
import { catchAllServices } from "@maple/backend-security/security/findings/rows"
import type { OrgId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { CloudSecurityStore } from "@maple/backend-security/cloud-security/CloudSecurityStore"
import { SecurityProductAccess } from "@maple/backend-security/security/SecurityProductAccess"
import { RuntimeReleaseCatalog } from "@maple/backend-security/security/RuntimeReleaseCatalog"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	cloudCoverage,
	cloudFailure,
	cloudSignal,
	codeSeverity,
	codeSignal,
	complianceCsv,
	dependencySeverity,
	dependencySignal,
	devicePolicySignal,
	deviceVulnerabilitySeverity,
	deviceVulnerabilitySignal,
	exposureSignals,
	runtimeSignals,
} from "./compliance-signals"

// The Compliance page: every security source's store read once per request, turned into signals,
// and each framework's controls evaluated against them. Behind `SecurityProductAccess`.

/** How far back telemetry (runtimes, scanner probes) is read. */
export const COMPLIANCE_TELEMETRY_WINDOW_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60),
	1000,
)
/** Open findings listed per control; the count covers the rest. */
export const FAILING_LISTED = 25
/** Rows listed per source as evidence at most, newest first; failing counts cover every row. */
const SOURCE_ROWS_LIMIT = 2000

/** A source's contribution, or none when it could not be read. */
interface SourceRead {
	readonly findings: ReadonlyArray<FindingSignal>
	readonly failures: ReadonlyArray<FailureCount>
	readonly passedChecks: ReadonlyArray<PassedCheckSignal>
	readonly coverage: ReadonlyArray<ComplianceCoverageKey>
}

const EMPTY: SourceRead = { findings: [], failures: [], passedChecks: [], coverage: [] }

const DEFAULT_CODE_FINDING_TITLE = "Security audit finding"

const decodeFindingTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))

/** Leniently reads a stored finding record's title so legacy JSONB shapes never fail the code source. */
const findingTitleOf = (record: unknown): string =>
	Option.match(decodeFindingTitle(record), {
		onNone: () => DEFAULT_CODE_FINDING_TITLE,
		onSome: ({ title }) => (Str.trim(title).length > 0 ? title : DEFAULT_CODE_FINDING_TITLE),
	})

/** A count per severity, for a source whose rules match every type. */
const countOf = (
	source: FailureCount["source"],
	severity: FailureCount["severity"],
	count: number | bigint | string,
): FailureCount => ({
	source,
	type: null,
	severity,
	securityControlId: null,
	relatedRequirements: [],
	count: Number(count),
})

export interface ComplianceServiceApi {
	readonly summary: (
		tenant: TenantContext,
	) => Effect.Effect<ComplianceSummaryResponse, ComplianceDisabledError | CompliancePersistenceError>
	readonly controls: (
		tenant: TenantContext,
		framework: ComplianceFrameworkId,
	) => Effect.Effect<ComplianceControlsResponse, ComplianceDisabledError | CompliancePersistenceError>
	readonly exportCsv: (
		tenant: TenantContext,
		framework: ComplianceFrameworkId,
	) => Effect.Effect<string, ComplianceDisabledError | CompliancePersistenceError>
}

/** A key whose source could not be read says so, instead of the advice to set it up. */
const coverageLabel = (
	key: ComplianceCoverageKey,
	present: ReadonlySet<ComplianceCoverageKey>,
	unavailable: ReadonlyArray<ComplianceReadSource>,
): string =>
	present.has(key)
		? COVERAGE_LABELS[key].present
		: unavailable.includes(READ_SOURCE_OF_COVERAGE[key])
			? `Not checked: the ${READ_SOURCE_OF_COVERAGE[key]} source could not be read`
			: COVERAGE_LABELS[key].missing

const coverageRows = (
	present: ReadonlySet<ComplianceCoverageKey>,
	keys: ReadonlyArray<ComplianceCoverageKey>,
	unavailable: ReadonlyArray<ComplianceReadSource>,
) =>
	Arr.map(
		keys,
		(key) =>
			new ComplianceCoverage({
				key,
				present: present.has(key),
				label: coverageLabel(key, present, unavailable),
			}),
	)

const frameworkSummary = (
	framework: ComplianceFrameworkId,
	evaluations: ReadonlyArray<ControlEvaluation>,
): ComplianceFrameworkSummary => {
	const info = frameworkOf(framework)
	return new ComplianceFrameworkSummary({
		id: info.id,
		name: info.name,
		version: info.version,
		description: info.description,
		...tallyOf(evaluations),
		total: evaluations.length,
	})
}

const controlResult = (
	evaluation: ControlEvaluation,
	present: ReadonlySet<ComplianceCoverageKey>,
	unavailable: ReadonlyArray<ComplianceReadSource>,
): ComplianceControlResult =>
	new ComplianceControlResult({
		id: evaluation.control.id,
		name: evaluation.control.name,
		description: evaluation.control.description,
		status: evaluation.status,
		failingCount: evaluation.failingCount,
		failing: Arr.map(
			Arr.take(evaluation.failing, FAILING_LISTED),
			(finding) =>
				new ComplianceFindingEvidence({
					source: finding.source,
					id: finding.id,
					type: finding.type,
					title: finding.title,
					severity: finding.severity,
					link: finding.link,
				}),
		),
		passed: Arr.map(
			evaluation.passed,
			(check) =>
				new CompliancePassedCheck({
					securityControlId: check.securityControlId,
					checks: check.checks,
				}),
		),
		coverage: [
			...coverageRows(present, evaluation.coverage, unavailable),
			...Arr.map(
				coverageRows(present, evaluation.supporting, unavailable),
				(row) => new ComplianceCoverage({ ...row, supporting: true }),
			),
			...coverageRows(present, evaluation.missing, unavailable),
		],
		unavailable: evaluation.unavailable,
	})

export class ComplianceService extends Context.Service<ComplianceService, ComplianceServiceApi>()(
	"@maple/backend/services/ComplianceService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const cloud = yield* CloudSecurityStore
			const securityProduct = yield* SecurityProductAccess
			const warehouse = yield* WarehouseQueryService
			const releaseCatalog = yield* RuntimeReleaseCatalog

			const requireRollout = Effect.fn("ComplianceService.requireRollout")(function* (orgId: OrgId) {
				if (!(yield* securityProduct.enabled(orgId))) {
					return yield* new ComplianceDisabledError({
						message: "Compliance is not enabled for this organization.",
					})
				}
			})

			/** A source's read, or none (logged) when it fails: the page shows what the others say. */
			const readSource = <E>(name: ComplianceReadSource, read: Effect.Effect<SourceRead, E>) =>
				read.pipe(
					Effect.map((result) => ({ name, result: Option.some(result) })),
					Effect.catch((error) =>
						Effect.logWarning("Compliance source read failed", error).pipe(
							Effect.annotateLogs({ source: name }),
							Effect.andThen(
								Effect.annotateCurrentSpan("maple.compliance.source_failed", true),
							),
							Effect.as({ name, result: Option.none<SourceRead>() }),
						),
					),
					Effect.withSpan("ComplianceService.readSource", {
						attributes: { "maple.compliance.source": name },
					}),
				)

			const exists = <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
				Effect.map(query, (rows) => rows.length > 0)

			const readCloud = (orgId: OrgId) =>
				Effect.gen(function* () {
					const [rows, states] = yield* Effect.all(
						[cloud.complianceRows(orgId), cloud.orgServiceStates(orgId)],
						{ concurrency: 2 },
					)
					return {
						findings: Arr.map(rows.findings, cloudSignal),
						failures: Arr.map(rows.failures, cloudFailure),
						passedChecks: rows.passed,
						coverage: cloudCoverage(states),
					} satisfies SourceRead
				})

			const readDependencies = (orgId: OrgId) =>
				Effect.gen(function* () {
					const activeRepos = yield* database.execute((db) =>
						db.run(
							PG.from(VcsRepositories)
								.innerJoin(VcsInstallations, "installation", (repo, installation) =>
									PG.and(
										repo.installationId.eq(installation.id),
										installation.orgId.eq(orgId),
										installation.status.eq("active"),
									),
								)
								.select(($) => ({ id: $.id }))
								.where(($) => [$.orgId.eq(orgId), $.status.eq("active")]),
						),
					)
					const activeRepoIds = Arr.map(activeRepos, (row) => row.id)
					if (!Arr.isReadonlyArrayNonEmpty(activeRepoIds)) return EMPTY
					const [counts, rows, scanned] = yield* Effect.all(
						[
							database.execute((db) =>
								db.run(
									PG.from(DependencyFindings)
										.select(($) => ({ severity: $.severity, count: PG.count() }))
										.where(($) => [
											$.orgId.eq(orgId),
											$.status.eq("open"),
											PG.inList($.repositoryId, activeRepoIds),
										])
										.groupBy("severity"),
								),
							),
							database.execute((db) =>
								db.run(
									PG.from(DependencyFindings)
										.select(($) => ({
											id: $.id,
											repositoryId: $.repositoryId,
											packageName: $.packageName,
											advisoryId: $.advisoryId,
											summary: $.summary,
											severity: $.severity,
										}))
										.where(($) => [
											$.orgId.eq(orgId),
											$.status.eq("open"),
											PG.inList($.repositoryId, activeRepoIds),
										])
										.orderBy(($) => [[$.updatedAt, "desc"]])
										.limit(SOURCE_ROWS_LIMIT),
								),
							),
							exists(
								database.execute((db) =>
									db.run(
										PG.from(DependencyScans)
											.select(($) => ({ id: $.id }))
											.where(($) => [
												$.orgId.eq(orgId),
												$.status.eq("completed"),
												PG.inList($.repositoryId, activeRepoIds),
											])
											.limit(1),
									),
								),
							),
						],
						{ concurrency: 3 },
					)
					return {
						...EMPTY,
						findings: Arr.map(rows, dependencySignal),
						failures: Arr.map(counts, (row) =>
							countOf("dependency", dependencySeverity(row.severity), row.count),
						),
						coverage: scanned ? ["dependency_scanning"] : [],
					} satisfies SourceRead
				})

			const readDevices = (orgId: OrgId) =>
				Effect.gen(function* () {
					const [policyCounts, vulnerabilityCounts, policies, vulnerabilities, connected] =
						yield* Effect.all(
							[
								database.execute((db) =>
									db.run(
										PG.from(DevicePolicyFindings)
											.select(($) => ({ critical: $.critical, count: PG.count() }))
											.where(($) => [$.orgId.eq(orgId), $.failingDeviceCount.gt(0)])
											.groupBy("critical"),
									),
								),
								// Few distinct scores: the severity band is worked out per group.
								database.execute((db) =>
									db.run(
										PG.from(DeviceVulnerabilityFindings)
											.select(($) => ({
												cvssScore: $.cvssScore,
												knownExploited: $.knownExploited,
												count: PG.count(),
											}))
											.where(($) => [$.orgId.eq(orgId), $.deviceCount.gt(0)])
											.groupBy("cvssScore", "knownExploited"),
									),
								),
								database.execute((db) =>
									db.run(
										PG.from(DevicePolicyFindings)
											.select(($) => ({
												connectionId: $.connectionId,
												policyId: $.policyId,
												name: $.name,
												critical: $.critical,
												failingDeviceCount: $.failingDeviceCount,
											}))
											.where(($) => [$.orgId.eq(orgId), $.failingDeviceCount.gt(0)])
											.orderBy(($) => [[$.lastSeenAt, "desc"]])
											.limit(SOURCE_ROWS_LIMIT),
									),
								),
								database.execute((db) =>
									db.run(
										PG.from(DeviceVulnerabilityFindings)
											.select(($) => ({
												connectionId: $.connectionId,
												cve: $.cve,
												cvssScore: $.cvssScore,
												knownExploited: $.knownExploited,
												deviceCount: $.deviceCount,
											}))
											.where(($) => [$.orgId.eq(orgId), $.deviceCount.gt(0)])
											.orderBy(($) => [[$.lastSeenAt, "desc"]])
											.limit(SOURCE_ROWS_LIMIT),
									),
								),
								exists(
									database.execute((db) =>
										db.run(
											PG.from(FleetConnections)
												.select(($) => ({ orgId: $.orgId }))
												// Connected is not evidence: until the first sync no policy has been read.
												.where(($) => [
													$.orgId.eq(orgId),
													$.findingsSyncedAt.isNotNull(),
												])
												.limit(1),
										),
									),
								),
							],
							{ concurrency: 5 },
						)
					return {
						...EMPTY,
						findings: Arr.appendAll(
							Arr.map(policies, devicePolicySignal),
							Arr.map(vulnerabilities, deviceVulnerabilitySignal),
						),
						failures: Arr.appendAll(
							Arr.map(policyCounts, (row) =>
								countOf("device_policy", row.critical ? "high" : "medium", row.count),
							),
							Arr.map(vulnerabilityCounts, (row) =>
								countOf(
									"device_vulnerability",
									deviceVulnerabilitySeverity(row.cvssScore, row.knownExploited),
									row.count,
								),
							),
						),
						coverage: connected ? ["device_management"] : [],
					} satisfies SourceRead
				})

			const readCode = (orgId: OrgId) =>
				Effect.gen(function* () {
					const [counts, rows, targeted] = yield* Effect.all(
						[
							database.execute((db) =>
								db.run(
									PG.from(SecurityAuditFindings)
										.select(($) => ({
											overallSeverity: $.overallSeverity,
											estimatedSeverity: $.estimatedSeverity,
											count: PG.count(),
										}))
										.where(($) => [
											$.orgId.eq(orgId),
											$.status.eq("open"),
											$.verdict.eq("confirmed"),
										])
										.groupBy("overallSeverity", "estimatedSeverity"),
								),
							),
							database.execute((db) =>
								db.run(
									PG.from(SecurityAuditFindings)
										.select(($) => ({
											id: $.id,
											targetId: $.targetId,
											fingerprint: $.fingerprint,
											record: PG.undecoded($.record),
											overallSeverity: $.overallSeverity,
											estimatedSeverity: $.estimatedSeverity,
										}))
										.where(($) => [
											$.orgId.eq(orgId),
											$.status.eq("open"),
											$.verdict.eq("confirmed"),
										])
										.orderBy(($) => [[$.updatedAt, "desc"]])
										.limit(SOURCE_ROWS_LIMIT),
								),
							),
							exists(
								database.execute((db) =>
									db.run(
										PG.from(SecurityAuditTargets)
											.select(($) => ({ id: $.id }))
											.where(($) => [$.orgId.eq(orgId)])
											.limit(1),
									),
								),
							),
						],
						{ concurrency: 3 },
					)
					return {
						...EMPTY,
						failures: Arr.map(counts, (row) =>
							countOf(
								"code_audit",
								codeSeverity(row.overallSeverity ?? row.estimatedSeverity),
								row.count,
							),
						),
						findings: Arr.map(rows, (row) =>
							codeSignal({
								id: row.id,
								targetId: row.targetId,
								fingerprint: row.fingerprint,
								title: findingTitleOf(row.record),
								severity: row.overallSeverity ?? row.estimatedSeverity,
							}),
						),
						coverage: targeted ? ["code_audit"] : [],
					} satisfies SourceRead
				})

			const readSettings = (orgId: OrgId) =>
				Effect.gen(function* () {
					const [sso, detections, destinations] = yield* Effect.all(
						[
							exists(
								database.execute((db) =>
									db.run(
										PG.from(OrgSsoConnections)
											.select(($) => ({ orgId: $.orgId }))
											.where(($) => [$.orgId.eq(orgId)])
											.limit(1),
									),
								),
							),
							exists(
								database.execute((db) =>
									db.run(
										PG.from(AlertRules)
											.select(($) => ({ id: $.id }))
											.where(($) => [
												$.orgId.eq(orgId),
												$.signalType.eq("audit"),
												$.enabled.eq(true),
											])
											.limit(1),
									),
								),
							),
							exists(
								database.execute((db) =>
									db.run(
										PG.from(AlertDestinations)
											.select(($) => ({ id: $.id }))
											.where(($) => [
												$.orgId.eq(orgId),
												$.enabled.eq(true),
												$.disabledAt.isNull(),
											])
											.limit(1),
									),
								),
							),
						],
						{ concurrency: 3 },
					)
					const coverage: ReadonlyArray<ComplianceCoverageKey> = [
						...(sso ? ["sso_configured" as const] : []),
						...(detections ? ["audit_detections" as const] : []),
						...(destinations ? ["alert_destinations" as const] : []),
					]
					return { ...EMPTY, coverage } satisfies SourceRead
				})

			const readTelemetry = (tenant: TenantContext) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					const params = {
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(Num.subtract(now, COMPLIANCE_TELEMETRY_WINDOW_MS)),
						endTime: formatWarehouseDateTime(now),
					}
					const [runtimes, signatures, exposed] = yield* Effect.all(
						[
							warehouse.compiledQuery(tenant, CH.compile(CH.runtimeVersionsQuery(), params), {
								profile: "aggregation",
								context: "complianceRuntimeVersions",
							}),
							warehouse.compiledQuery(tenant, CH.compile(CH.scannerSignaturesQuery(), params), {
								profile: "aggregation",
								context: "complianceScannerSignatures",
							}),
							warehouse.compiledQuery(
								tenant,
								CH.compile(CH.scannerExposedQuery({ limit: 200 }), params),
								{ profile: "aggregation", context: "complianceScannerExposed" },
							),
						],
						{ concurrency: 3 },
					)
					const products = Arr.dedupe(
						Arr.flatMap(runtimes, (row): ReadonlyArray<RuntimeProduct> => {
							const product = runtimeProductOf(row.runtimeName, row.sdkLanguage)
							return product === undefined ? [] : [product]
						}),
					)
					const releases = yield* releaseCatalog.releases(products)
					const catchAll = new Set(Arr.map(catchAllServices(signatures), (entry) => entry.service))
					const findings = Arr.appendAll(
						runtimeSignals(
							Arr.map(runtimes, (row) => ({
								service: row.service,
								runtimeName: row.runtimeName,
								posture: runtimePosture(row, (product) => releases[product]),
							})),
						),
						exposureSignals(exposed, catchAll),
					)
					return {
						...EMPTY,
						findings,
						failures: failureCountsOf(findings),
						// Services sending traces: their runtimes and inbound requests are checked. A runtime
						// whose release dates could not be read was not checked, so it must not pass.
						coverage:
							runtimes.length === 0
								? []
								: Arr.every(products, (product) => releases[product] !== undefined)
									? ["runtime_telemetry", "exposure_telemetry"]
									: ["exposure_telemetry"],
					} satisfies SourceRead
				})

			const collect = Effect.fn("ComplianceService.collect")(function* (tenant: TenantContext) {
				yield* requireRollout(tenant.orgId)
				const reads = yield* Effect.all(
					[
						readSource("cloud", readCloud(tenant.orgId)),
						readSource("dependencies", readDependencies(tenant.orgId)),
						readSource("devices", readDevices(tenant.orgId)),
						readSource("code", readCode(tenant.orgId)),
						readSource("settings", readSettings(tenant.orgId)),
						readSource("telemetry", readTelemetry(tenant)),
					],
					{ concurrency: "unbounded" },
				)
				const unavailable: ReadonlyArray<ComplianceReadSource> = Arr.flatMap(reads, (read) =>
					Option.isNone(read.result) ? [read.name] : [],
				)
				if (unavailable.length === reads.length) {
					return yield* new CompliancePersistenceError({
						message: "No security source could be read.",
					})
				}
				const read = Arr.getSomes(Arr.map(reads, (entry) => entry.result))
				const signals: ComplianceSignals = {
					findings: Arr.flatMap(read, (entry) => entry.findings),
					failures: Arr.flatMap(read, (entry) => entry.failures),
					passedChecks: Arr.flatMap(read, (entry) => entry.passedChecks),
					coverage: Arr.dedupe(Arr.flatMap(read, (entry) => entry.coverage)),
					unavailable,
				}
				yield* Effect.annotateCurrentSpan({
					"maple.compliance.findings": signals.findings.length,
					"maple.compliance.passed_checks": signals.passedChecks.length,
					"maple.compliance.coverage": signals.coverage.length,
					"maple.compliance.unavailable": unavailable.length,
				})
				return { signals, unavailable, evaluatedAt: yield* Clock.currentTimeMillis }
			})

			const summary = Effect.fn("ComplianceService.summary")(function* (tenant: TenantContext) {
				const { signals, unavailable, evaluatedAt } = yield* collect(tenant)
				const present = new Set(signals.coverage)
				return new ComplianceSummaryResponse({
					frameworks: Arr.map(COMPLIANCE_FRAMEWORKS, (framework) =>
						frameworkSummary(framework.id, evaluateFramework(framework.id, signals)),
					),
					coverage: coverageRows(present, COMPLIANCE_COVERAGE_KEYS, unavailable),
					unavailable,
					cisEvidence: cisEvidenceOf(signals),
					evaluatedAt,
				})
			})

			const controls = Effect.fn("ComplianceService.controls")(function* (
				tenant: TenantContext,
				framework: ComplianceFrameworkId,
			) {
				yield* Effect.annotateCurrentSpan("maple.compliance.framework", framework)
				const { signals, unavailable, evaluatedAt } = yield* collect(tenant)
				const evaluations = evaluateFramework(framework, signals)
				const present = new Set(signals.coverage)
				return new ComplianceControlsResponse({
					framework: frameworkSummary(framework, evaluations),
					controls: Arr.map(evaluations, (evaluation) =>
						controlResult(evaluation, present, unavailable),
					),
					unavailable,
					cisEvidence: cisEvidenceOf(signals),
					evaluatedAt,
				})
			})

			const exportCsv = Effect.fn("ComplianceService.exportCsv")(function* (
				tenant: TenantContext,
				framework: ComplianceFrameworkId,
			) {
				yield* Effect.annotateCurrentSpan("maple.compliance.framework", framework)
				const { signals, unavailable } = yield* collect(tenant)
				return complianceCsv(framework, evaluateFramework(framework, signals), unavailable)
			})

			return { summary, controls, exportCsv } satisfies ComplianceServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			CloudSecurityStore.layer,
			SecurityProductAccess.layer,
			WarehouseQueryService.layer,
			RuntimeReleaseCatalog.layer,
		]),
	)
}
