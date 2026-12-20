import { describe, expect, it } from "vitest"
import type { AuditCheckResult } from "@maple/domain/setup-audit"
import {
	type ConfigAuditInputs,
	type SetupAuditInputs,
	type WarehouseAuditInputs,
	SETUP_AUDIT_CHECKS,
	classifyService,
	quoteSafely,
	runSetupAudit,
} from "./setup-audit"
import {
	buildIntegrationInventory,
	type IntegrationInventoryInputs,
} from "@maple/backend-integrations/integration-inventory"
import { Array as Arr, Option, String as Str } from "effect"

const NOW = Date.UTC(2026, 6, 27, 12, 0, 0)
const HOUR = 60 * 60_000

/** A destination with no delivery failures recorded. */
const deliveringOk = { consecutiveFailures: 0, disabledAt: null, disabledReason: null }

/** A fully healthy org — every check passes. Each test perturbs exactly one field. */
const healthyConfig: ConfigAuditInputs = {
	telemetry: "present",
	alertRules: [
		{
			id: "rule-1",
			name: "API error rate",
			enabled: true,
			destinationIds: ["dest-1"],
			escalationChainIds: [],
			windowMinutes: 5,
			evaluationIntervalMinutes: 1,
			lastScheduledAt: NOW - 60_000,
			createdAt: NOW - 10 * 24 * HOUR,
		},
	],
	alertRuleStates: [{ ruleId: "rule-1", lastEvaluatedAt: NOW - 60_000, lastError: null }],
	alertDestinations: [
		{ id: "dest-1", name: "#alerts", enabled: true, lastTestError: null, ...deliveringOk },
	],
	errorNotificationPolicy: { enabled: true, destinationIds: ["dest-1"] },
	anomalyDetector: { enabled: true },
	dashboardCount: 2,
	samplingPolicy: null,
	attributeMappings: [],
	clickhouse: null,
	integrations: [{ provider: "cloudflare", revokedAt: null }],
	cloudflareAnalytics: [
		{
			dataset: "httpRequests",
			zoneName: "example.com",
			lastSuccessAt: NOW - 5 * 60_000,
			lastErrorAt: null,
			lastError: null,
		},
	],
	vcsRepositories: [{ id: "repo-1", fullName: "acme/api", syncStatus: "active", lastSyncError: null }],
	scrapeTargets: [{ id: "target-1", name: "api metrics", enabled: true, lastScrapeError: null }],
	openRecommendationCount: 0,
}

const spanKey = (key: string, usageCount = 100) => ({ scope: "span", key, usageCount })
const resourceKey = (key: string, usageCount = 100) => ({ scope: "resource", key, usageCount })

/** Rootless rows as the query returns them: each carries the org-wide totals of all the rows. */
const withOrgTotals = (
	rows: ReadonlyArray<{
		readonly entryService: string
		readonly traceCount: number
		readonly rootlessCount: number
		readonly sampledRootlessCount: number
		readonly externalParentCount?: number
	}>,
) => {
	const sum = (pick: (row: (typeof rows)[number]) => number) =>
		Arr.reduce(rows, 0, (total, row) => total + pick(row))
	const totals = {
		orgTraceCount: sum((row) => row.traceCount),
		orgRootlessCount: sum((row) => row.rootlessCount),
		orgSampledRootlessCount: sum((row) => row.sampledRootlessCount),
		orgExternalParentCount: sum((row) => row.externalParentCount ?? 0),
	}
	return Arr.map(rows, (row) => ({ externalParentCount: 0, ...row, ...totals }))
}

const healthyRule = Arr.getUnsafe(healthyConfig.alertRules, 0)

/** A fully healthy telemetry snapshot: every telemetry check passes against it. */
const healthyWarehouse: WarehouseAuditInputs = {
	lookbackHours: 24,
	logCorrelationHours: 6,
	attributeKeys: [
		spanKey("http.request.method"),
		spanKey("db.query.text"),
		resourceKey("service.version"),
		resourceKey("deployment.environment.name"),
		resourceKey("vcs.repository.url.full"),
		resourceKey("vcs.ref.head.revision"),
		{ scope: "log", key: "order.id", usageCount: 50 },
		{ scope: "log", key: "user.id", usageCount: 50 },
		{ scope: "log", key: "tenant.id", usageCount: 50 },
	],
	serviceUsage: [{ serviceName: "api", logCount: 500, traceCount: 900, metricCount: 40 }],
	spanShape: [
		{
			serviceName: "api",
			spanCount: 900,
			errorCount: 9,
			serverCount: 400,
			consumerCount: 0,
			noEnvCount: 0,
			spanNameCount: 30,
			badStatusCodes: [],
			badSpanKinds: [],
		},
	],
	logSeverity: [{ serviceName: "api", severityText: "INFO", logCount: 500 }],
	metricLabels: [{ attributeKey: "http.route", valueCardinality: 40 }],
	peerValues: [{ attributeKey: "peer.service", attributeValue: "tinybird", usageCount: 20 }],
	dbEdges: [{ serviceName: "api", dbSystem: "postgresql", dbNamespace: "orders", callCount: 100 }],
	logCorrelation: [
		{
			serviceName: "api",
			logCount: 500,
			uncorrelatedCount: 10,
			errorLogCount: 4,
			uncorrelatedErrorCount: 0,
		},
	],
	traceCompleteness: {
		windowMinutes: 60,
		traceSampleModulus: 1,
		orphans: [
			{
				serviceName: "api",
				childCount: 800,
				orphanCount: 4,
				sampledOrphanCount: 0,
				externalParentCount: 0,
				sampleTraceIds: [],
			},
		],
		rootless: withOrgTotals([
			{ entryService: "api", traceCount: 10_000, rootlessCount: 1, sampledRootlessCount: 0 },
		]),
		inboundRoutes: [],
	},
	services: [
		{ serviceName: "api", namespaces: [], environments: ["production"], sdkLanguages: ["nodejs"] },
	],
	resourceKeySamples: [],
	resourceKeyServices: [],
}

const healthyServiceSpans = Arr.getUnsafe(healthyWarehouse.spanShape, 0)

/** Overrides on top of the healthy telemetry snapshot. */
const warehouse = (overrides: Partial<WarehouseAuditInputs> = {}): WarehouseAuditInputs => ({
	...healthyWarehouse,
	...overrides,
})

const inputs = (config: Partial<ConfigAuditInputs> = {}): SetupAuditInputs => ({
	now: NOW,
	config: { ...healthyConfig, ...config },
	warehouse: healthyWarehouse,
})

/** Explicit-warehouse variant — a default parameter would swallow a deliberate `undefined`. */
const inputsWith = (
	warehouse: WarehouseAuditInputs | undefined,
	config: Partial<ConfigAuditInputs> = {},
): SetupAuditInputs => ({ now: NOW, config: { ...healthyConfig, ...config }, warehouse })

const check = (report: ReturnType<typeof runSetupAudit>, id: string): AuditCheckResult => {
	const found = Option.getOrUndefined(Arr.findFirst(report.checks, (row) => row.id === id))
	if (!found) throw new Error(`no check ${id} in report`)
	return found
}

it("runSetupAudit — baseline", () => {
	// passes every check for a healthy org
	const report = runSetupAudit(inputs())
	const failures = Arr.filter(report.checks, (row) => row.status !== "pass")
	expect.soft(failures).toEqual([])
	expect.soft(report.summary.pass).toBe(SETUP_AUDIT_CHECKS.length)
	expect.soft(report.dataStatus).toBe("ok")

	// uses unique check ids
	const ids = Arr.map(SETUP_AUDIT_CHECKS, (row) => row.id)
	expect.soft(new Set(ids).size).toBe(ids.length)
})

it("CFG-ALERT-05 — rules are evaluating", () => {
	{
		// flags a rule that has never been scheduled once past the grace period
		const report = runSetupAudit(
			inputs({
				alertRules: [{ ...healthyRule, lastScheduledAt: null, createdAt: NOW - 3 * HOUR }],
				alertRuleStates: [],
			}),
		)
		expect.soft(check(report, "CFG-ALERT-05").affected[0]?.note).toBe("never evaluated")
	}
	{
		// gives a freshly created rule its grace period
		const report = runSetupAudit(
			inputs({
				alertRules: [{ ...healthyRule, lastScheduledAt: null, createdAt: NOW - 10 * 60_000 }],
				alertRuleStates: [],
			}),
		)
		expect.soft(check(report, "CFG-ALERT-05").status).toBe("pass")
	}
	{
		// flags a rule whose scheduler claim has gone stale
		const report = runSetupAudit(
			inputs({ alertRules: [{ ...healthyRule, lastScheduledAt: NOW - 4 * HOUR }] }),
		)
		expect.soft(check(report, "CFG-ALERT-05").affected[0]?.note).toBe("last evaluated 4 hours ago")
	}
})

it("CFG-NOTIF-01 — error notifications reach someone", () => {
	{
		// fails when the policy is explicitly disabled
		const report = runSetupAudit(
			inputs({ errorNotificationPolicy: { enabled: false, destinationIds: ["dest-1"] } }),
		)
		const result = check(report, "CFG-NOTIF-01")
		expect.soft(result.detail).toContain("turned off")
		expect.soft(result.severity).toBe("critical")
	}
	{
		// treats a missing policy row as enabled-but-unrouted
		// The table defaults to enabled with an empty destination list, so an org that never opened
		// the settings page has error notifications on that deliver nowhere.
		const report = runSetupAudit(inputs({ errorNotificationPolicy: null }))
		expect.soft(check(report, "CFG-NOTIF-01").detail).toContain("no destination is selected")
	}
})

describe("CFG-SAMP-01 — sampling is understood", () => {
	it("passes when no policy row exists", () => {
		expect(check(runSetupAudit(inputs({ samplingPolicy: null })), "CFG-SAMP-01").status).toBe("pass")
	})
})

describe("CFG-MAP-01 / CFG-MAP-02 — mapping liveness", () => {
	const mapping = {
		id: "map-1",
		name: "legacy status code",
		enabled: true,
		sourceContext: "span",
		sourceKey: "http.status_code",
		targetKey: "http.response.status_code",
		operation: "copy",
		updatedAt: NOW - 10 * 24 * HOUR,
	}

	it("ignores a disabled or resource-scoped mapping", () => {
		const report = runSetupAudit(
			inputs({
				attributeMappings: [
					{ ...mapping, enabled: false },
					{ ...mapping, id: "map-2", sourceContext: "resource" },
				],
			}),
		)
		expect(check(report, "CFG-MAP-01").status).toBe("pass")
	})
})

describe("CFG-BYOC-01 / CFG-BYOC-02 — bring-your-own ClickHouse", () => {
	const settings = {
		syncStatus: "connected",
		lastSyncError: null,
		schemaVersion: "0007",
		expectedSchemaVersion: "0007",
	}

	it("passes both checks for a managed (non-BYO) org", () => {
		{
			const report = runSetupAudit(inputs({ clickhouse: null }))
			expect.soft(check(report, "CFG-BYOC-01").status).toBe("pass")
			expect.soft(check(report, "CFG-BYOC-02").status).toBe("pass")
		}
		{
			// abbreviates a project-revision hash left behind by older code
			const report = runSetupAudit(
				inputs({ clickhouse: { ...settings, schemaVersion: "4d5d918315933608d316aa8d6e6b5794" } }),
			)
			const detail = check(report, "CFG-BYOC-02").detail ?? ""
			expect.soft(detail).toContain("an unrecognized version (4d5d9183…)")
			expect.soft(detail).not.toContain("d316aa8d")
		}
	})
})

describe("integration checks", () => {
	it("CFG-INTEG-01 flags a revoked connection", () => {
		const report = runSetupAudit(
			inputs({ integrations: [{ provider: "cloudflare", revokedAt: NOW - HOUR }] }),
		)
		const result = check(report, "CFG-INTEG-01")
		expect(result.status).toBe("fail")
		expect(result.affected[0]).toMatchObject({ kind: "integration", name: "cloudflare" })
	})

	describe("inventory-backed integration checks", () => {
		const inventoryOf = (partial: Partial<IntegrationInventoryInputs>) =>
			buildIntegrationInventory(
				{
					oauthConnections: [],
					vcsInstallations: [],
					vcsRepositories: [],
					cloudflareStates: [],
					cloudflareLogpush: [],
					cloudflareHyperdrives: [],
					gcpConnectors: [],
					gcpResourceCounts: [],
					awsConnections: [],
					supabaseConnection: null,
					supabaseProjects: [],
					fleetConnection: null,
					railwayConnection: null,
					railwayEnvironments: [],
					vercelConnection: null,
					vercelProjectCount: 0,
					planetscaleConnection: null,
					planetscaleDatabases: [],
					planetscalePollStates: [],
					scrapeTargets: [],
					chatWorkspaces: [],
					searchConsoleSites: [],
					...partial,
				},
				NOW,
			)
		const railwayConnection = {
			workspaceNames: "acme",
			authFailedAt: null,
			lastSuccessAt: NOW - 60_000,
			lastErrorAt: null,
			lastError: null,
			createdAt: NOW - 30 * 24 * HOUR,
		}

		it("CFG-INTEG-04 reports a rejected Railway token even with no environments", () => {
			const report = runSetupAudit(
				inputs({
					integrationInventory: inventoryOf({
						railwayConnection: { ...railwayConnection, authFailedAt: NOW - HOUR },
					}),
				}),
			)
			const result = check(report, "CFG-INTEG-04")
			expect.soft(result.status).toBe("fail")
			expect.soft(result.affected[0]?.note).toContain("Railway rejected the API token")

			// CFG-INTEG-05 flags a PlanetScale grant waiting for an organization, but not a revoked one
			const grant = {
				provider: "planetscale",
				externalAccountName: "acme",
				externalUserEmail: null,
				revokedAt: null,
				createdAt: NOW - HOUR,
			}
			const pending = runSetupAudit(
				inputs({ integrationInventory: inventoryOf({ oauthConnections: [grant] }) }),
			)
			expect
				.soft(check(pending, "CFG-INTEG-05").affected[0]?.note)
				.toContain("no PlanetScale organization is selected")

			// A revoked grant is CFG-INTEG-01's finding; reporting it twice would double-count one problem.
			const revoked = runSetupAudit(
				inputs({
					integrationInventory: inventoryOf({
						oauthConnections: [{ ...grant, revokedAt: NOW - HOUR }],
					}),
				}),
			)
			expect.soft(check(revoked, "CFG-INTEG-05").status).toBe("pass")
		})

		const planetscaleConnection = {
			psOrganization: "acme",
			detectedPermissions: { readDatabases: true, readOrganization: true },
			metricsEnabled: true,
			eventsEnabled: true,
			lastInventoryAt: NOW - 30 * 60_000,
			lastInventoryError: null,
			createdAt: NOW - 30 * 24 * HOUR,
		}
		const planetscaleDatabase = {
			databaseId: "db-1",
			name: "maple",
			kind: "postgresql",
			region: "us-east",
			state: "ready",
		}
		const neverPolled = {
			databaseId: "db-1",
			dataset: "deploy_requests",
			lastSuccessAt: null,
			lastErrorAt: null,
			lastError: null,
		}

		it("CFG-INTEG-05 reports a missing permission alongside failing databases, with a reconnect fix", () => {
			{
				const report = runSetupAudit(
					inputs({
						integrationInventory: inventoryOf({
							planetscaleConnection: {
								...planetscaleConnection,
								detectedPermissions: { readDatabases: false, readOrganization: true },
							},
							planetscaleDatabases: [planetscaleDatabase],
							planetscalePollStates: [
								{ ...neverPolled, lastErrorAt: NOW - 60_000, lastError: "401 unauthorized" },
							],
						}),
					}),
				)
				const result = check(report, "CFG-INTEG-05")
				expect
					.soft(Arr.map(result.affected, (entity) => entity.note))
					.toEqual([expect.stringContaining("The grant lacks readDatabases"), "401 unauthorized"])
				expect.soft(result.fixHint).toContain("reconnect PlanetScale")
			}
			{
				// CFG-INTEG-05 tells an org with no PlanetScale organization selected to pick one
				const report = runSetupAudit(
					inputs({
						integrationInventory: inventoryOf({
							oauthConnections: [
								{
									provider: "planetscale",
									externalAccountName: "acme",
									externalUserEmail: null,
									revokedAt: null,
									createdAt: NOW - 2 * HOUR,
								},
							],
						}),
					}),
				)
				expect
					.soft(check(report, "CFG-INTEG-05").fixHint)
					.toContain("pick the PlanetScale organization")
			}
			{
				// CFG-INTEG-07 reports a rejected Vercel token and an errored drain
				const vercelConnection = {
					teamName: "acme",
					authFailedAt: null,
					logsEnabled: true,
					tracesEnabled: true,
					aiGatewayEnabled: true,
					speedInsightsEnabled: false,
					webAnalyticsEnabled: false,
					auditLogEnabled: false,
					logDrainState: { status: "enabled", lastError: null },
					traceDrainState: { status: "errored", lastError: "limits-exceeded" },
					aiGatewayDrainState: { status: "enabled", lastError: null },
					speedInsightsDrainState: null,
					webAnalyticsDrainState: null,
					auditLogDrainState: null,
					lastSuccessAt: NOW - 60_000,
					lastErrorAt: null,
					lastError: null,
					createdAt: NOW - 30 * 24 * HOUR,
				}
				const errored = check(
					runSetupAudit(inputs({ integrationInventory: inventoryOf({ vercelConnection }) })),
					"CFG-INTEG-07",
				)
				expect.soft(errored.status).toBe("fail")
				expect
					.soft(errored.affected)
					.toEqual([{ kind: "integration", name: "drain traces", note: "limits-exceeded" }])
				const rejected = check(
					runSetupAudit(
						inputs({
							integrationInventory: inventoryOf({
								vercelConnection: {
									...vercelConnection,
									authFailedAt: NOW - HOUR,
									traceDrainState: { status: "enabled", lastError: null },
								},
							}),
						}),
					),
					"CFG-INTEG-07",
				)
				expect
					.soft(
						Arr.some(rejected.affected, (entity) =>
							Str.includes("Vercel rejected the access token")(entity.note ?? ""),
						),
					)
					.toBe(true)
			}
		})
	})

	it("CFG-INTEG-02 masks credentials quoted in a stored provider error", () => {
		const result = check(
			runSetupAudit(
				inputs({
					cloudflareAnalytics: [
						{
							dataset: "httpRequests",
							zoneName: "example.com",
							lastSuccessAt: NOW - 3 * HOUR,
							lastErrorAt: NOW - HOUR,
							lastError: "401 from upstream: Authorization: Bearer abc123secretvalue",
						},
					],
				}),
			),
			"CFG-INTEG-02",
		)
		expect(result.affected[0]?.note).toContain("Authorization: [redacted]")
		expect(result.affected[0]?.note).not.toContain("abc123secretvalue")
	})

	it.each([{ enabled: false }, { enabled: true, maxDuration: 0 }])(
		"CFG-INTEG-02 lists unavailable settings %j without counting a stale error as failed",
		(settings) => {
			const state = {
				dataset: "firewall_events",
				zoneName: "example.com",
				lastSuccessAt: null,
				lastErrorAt: NOW - HOUR,
				lastError: "OAuth request timed out",
				settingsJson: JSON.stringify(settings),
			}
			const result = check(runSetupAudit(inputs({ cloudflareAnalytics: [state] })), "CFG-INTEG-02")
			expect(result.status).toBe("pass")
			expect(result.detail).toContain("not included in the Cloudflare plan")
			expect(result.affected).toEqual([
				expect.objectContaining({
					name: "firewall_events · example.com",
					note: expect.stringContaining("unavailable"),
				}),
			])
		},
	)

	it("CFG-INTEG-02 does not suppress an error for unknown settings", () => {
		for (const settingsJson of [
			null,
			"invalid json",
			"{}",
			'{"enabled":"false"}',
			'{"maxDuration":null}',
		] as const) {
			const result = check(
				runSetupAudit(
					inputs({
						cloudflareAnalytics: [
							{
								dataset: "http_requests",
								zoneName: null,
								lastSuccessAt: null,
								lastErrorAt: NOW - HOUR,
								lastError: "real error",
								settingsJson,
							},
						],
					}),
				),
				"CFG-INTEG-02",
			)
			expect.soft(result.status, String(settingsJson)).toBe("fail")
		}
	})
})

/** Runs the audit against a perturbed telemetry snapshot, with configuration left healthy. */
const telemetry = (overrides: Partial<WarehouseAuditInputs>) =>
	runSetupAudit(inputsWith(warehouse(overrides)))

it("ING-01 — service names agree across signals", () => {
	{
		// flags a name that appears in logs but never in traces
		const report = telemetry({
			serviceUsage: [
				{ serviceName: "api", logCount: 500, traceCount: 900, metricCount: 40 },
				{ serviceName: "api-server", logCount: 300, traceCount: 0, metricCount: 0 },
			],
		})
		const result = check(report, "ING-01")
		expect.soft(result.status).toBe("fail")
		expect.soft(result.affected[0]).toMatchObject({
			name: "api-server",
			note: 'logs only; traces arrive as "api"',
		})
	}
	{
		// ignores a logs-only service with no traced twin: it logs without a tracer
		const report = telemetry({
			serviceUsage: [
				{ serviceName: "maple-api", logCount: 500, traceCount: 900, metricCount: 40 },
				{ serviceName: "maple-sandbox", logCount: 300, traceCount: 0, metricCount: 0 },
				{ serviceName: "maple-api-pr-2408", logCount: 30, traceCount: 0, metricCount: 0 },
			],
		})
		expect.soft(check(report, "ING-01").status).toBe("pass")
	}
	{
		// ignores metrics-only names — scraped exporters legitimately never trace
		const report = telemetry({
			serviceUsage: [
				{ serviceName: "api", logCount: 500, traceCount: 900, metricCount: 40 },
				{ serviceName: "cloudflare/example.com", logCount: 0, traceCount: 0, metricCount: 12 },
				{ serviceName: "node-cadvisor", logCount: 0, traceCount: 0, metricCount: 900 },
			],
		})
		expect.soft(check(report, "ING-01").status).toBe("pass")
	}
})

it("LOG-01 — traced services also log", () => {
	{
		// stays quiet for an org that sends no logs at all
		const report = telemetry({
			serviceUsage: [{ serviceName: "api", logCount: 0, traceCount: 900, metricCount: 0 }],
			logCorrelation: [],
		})
		expect.soft(check(report, "LOG-01").status).toBe("pass")
	}
	{
		// flags the inconsistent service once the org logs elsewhere
		const report = telemetry({
			serviceUsage: [
				{ serviceName: "api", logCount: 500, traceCount: 900, metricCount: 0 },
				{ serviceName: "worker", logCount: 0, traceCount: 200, metricCount: 0 },
			],
		})
		const result = check(report, "LOG-01")
		expect.soft(result.status).toBe("fail")
		expect.soft(result.affected[0]?.name).toBe("worker")
	}
})

describe("LOG-02 — logs carry trace context", () => {
	const broken = [
		{
			serviceName: "api",
			logCount: 500,
			uncorrelatedCount: 500,
			errorLogCount: 20,
			uncorrelatedErrorCount: 20,
		},
	]

	it("flags a traced service whose logs have no trace_id", () => {
		{
			const result = check(telemetry({ logCorrelation: broken }), "LOG-02")
			expect.soft(result.status).toBe("fail")
			expect.soft(result.severity).toBe("warn")
			expect.soft(result.affected[0]?.note).toContain("100% of logs have no trace_id")
			expect.soft(result.affected[0]?.note).toContain("20 error-level")
		}
		{
			// ignores an untraced service — there is no trace context to attach
			const report = telemetry({
				serviceUsage: [{ serviceName: "api", logCount: 500, traceCount: 0, metricCount: 0 }],
				logCorrelation: broken,
			})
			expect.soft(check(report, "LOG-02").status).toBe("pass")
		}
		{
			// never quotes a secret from the sampled message
			const report = telemetry({
				logCorrelation: [
					{
						serviceName: "api",
						logCount: 461,
						uncorrelatedCount: 444,
						errorLogCount: 0,
						uncorrelatedErrorCount: 0,
						topUncorrelatedMessage: "booting with token=ghp_9f8e7d6c5b4a3210fedcba9876543210abcd",
					},
				],
			})
			const note = check(report, "LOG-02").affected[0]?.note ?? ""
			expect.soft(note).toContain("token=[redacted]")
			expect.soft(note).not.toContain("ghp_")
		}
	})
})

describe("resource-attribute coverage", () => {
	it("falls back to the org-wide key check when the per-service read returns no rows", () => {
		expect(check(telemetry({ serviceResourceKeys: [] }), "RES-02").status).toBe("pass")
		const missing = telemetry({
			serviceResourceKeys: [],
			attributeKeys: Arr.filter(healthyWarehouse.attributeKeys, (row) => row.key !== "service.version"),
		})
		expect(check(missing, "RES-02").status).toBe("fail")
	})
})

it("NAME-03 — reserved namespace", () => {
	{
		// flags customer attributes in the maple_ namespace
		const report = telemetry({
			attributeKeys: [...healthyWarehouse.attributeKeys, spanKey("maple_tenant")],
		})
		const result = check(report, "NAME-03")
		expect.soft(result.status).toBe("fail")
		expect.soft(result.affected[0]?.name).toBe("maple_tenant")
	}
	{
		// does not flag ordinary namespaced keys
		const report = telemetry({
			attributeKeys: [...healthyWarehouse.attributeKeys, spanKey("maplesyrup.batch")],
		})
		expect.soft(check(report, "NAME-03").status).toBe("pass")
	}
	{
		// does not flag the maple_ai.* keys Maple's ingest stamps on agent spans
		const report = telemetry({
			attributeKeys: [
				...healthyWarehouse.attributeKeys,
				spanKey("maple_ai.session.id"),
				spanKey("maple_ai.usage.input_tokens"),
			],
		})
		expect.soft(check(report, "NAME-03").status).toBe("pass")
	}
})

it("PII-01 — secrets in attribute names", () => {
	// names the service and span that emit a flagged key
	const key = "http.request.header.x-maple-maintenance-token"
	const report = telemetry({
		attributeKeys: [...healthyWarehouse.attributeKeys, spanKey(key)],
		sensitiveKeyEmitters: [{ key, serviceName: "cli", spanName: "http.client POST" }],
	})
	expect.soft(check(report, "PII-01").affected[0]?.note).toBe('span; sent by cli on "http.client POST"')

	// flags attribute keys that can expose sensitive values
	for (const key of [
		"user.password",
		"http.request.header.authorization",
		"api_key",
		"auth.accessToken",
		"payment.credit_card",
		"http.request.header.x-maple-maintenance-token",
		"cookie",
		"session.cookie",
		"http.request.header.cookie",
		"oauth.client_secret",
		"credit.card.number",
		"creditcard_number",
		"db.password.hash",
		"user.ssn_last4",
	]) {
		const report = telemetry({ attributeKeys: [...healthyWarehouse.attributeKeys, spanKey(key)] })
		expect.soft(check(report, "PII-01").status, key).toBe("fail")
	}

	// allows usage counters, metadata and other non-sensitive attribute keys
	for (const key of [
		"gen_ai.usage.output_tokens",
		"gen_ai.usage.input_tokens",
		"db.query.text",
		"http.route",
		"user.id",
		// Keys that describe a credential rather than hold one.
		"maple.api_key.id",
		"cookie_consent",
		"has_cookie",
		"maple.api_key.kind",
		"maple.api_key.last_used_memo_hit",
		"maple.app.auth.has_token",
		"maple.device.credential_id",
		"maple.tinybird.token.scope",
		"vcs.provider.token_cache",
		"maple.app.widget.fetch.credential_rejected",
		"user.password_changed",
		"auth.password.policy",
		"maple.app.auth.has_password",
	]) {
		const report = telemetry({ attributeKeys: [...healthyWarehouse.attributeKeys, spanKey(key)] })
		expect.soft(check(report, "PII-01").status, key).toBe("pass")
	}
})

describe("MAP-02 — database identity", () => {
	const edges = (
		...rows: ReadonlyArray<readonly [service: string, system: string, namespace: string, calls: number]>
	) =>
		telemetry({
			dbEdges: Arr.map(rows, ([serviceName, dbSystem, dbNamespace, callCount]) => ({
				serviceName,
				dbSystem,
				dbNamespace,
				callCount,
			})),
		})

	it("flags a dependency whose calls carry no namespace", () => {
		{
			const result = check(edges(["api", "postgresql", "", 100]), "MAP-02")
			expect.soft(result.status).toBe("fail")
			expect.soft(result.affected[0]?.name).toBe("api")
			expect.soft(result.affected[0]?.note).toBe("postgresql calls carry no `db.namespace`")
			expect.soft(result.detail).toContain("1 database dependency arrives with no database name")
		}
		{
			// leads with both causes and keeps a split service in view beside many Hyperdrive ones
			const result = check(
				edges(
					["a", "postgresql", "hyperdrive", 900],
					["b", "postgresql", "hyperdrive", 800],
					["c", "postgresql", "hyperdrive", 700],
					["d", "postgresql", "hyperdrive", 600],
					["cli", "clickhouse", "", 446],
					["cli", "clickhouse", "default", 28],
				),
				"MAP-02",
			)
			expect
				.soft(result.detail)
				.toMatch(
					/^5 database dependencies lack a usable name \(4 behind Cloudflare Hyperdrive, 1 split across nodes\)\./,
				)
			expect.soft(Arr.map(Arr.take(result.affected, 2), (entity) => entity.name)).toEqual(["a", "cli"])
			expect.soft(result.affectedCount).toBe(5)
		}
	})
})

describe("trace completeness", () => {
	const traces = (overrides: Partial<NonNullable<WarehouseAuditInputs["traceCompleteness"]>>) =>
		telemetry({ traceCompleteness: { ...healthyWarehouse.traceCompleteness!, ...overrides } })

	describe("TRC-04 — inbound requests continuing an outside trace", () => {
		// maple-api in prod: every orphan and rootless trace came from an external MCP client.
		const external = traces({
			orphans: [
				{
					serviceName: "api",
					childCount: 1_500,
					orphanCount: 140,
					sampledOrphanCount: 0,
					externalParentCount: 140,
					sampleTraceIds: [],
				},
			],
			rootless: withOrgTotals([
				{
					entryService: "api",
					traceCount: 7_400,
					rootlessCount: 44,
					sampledRootlessCount: 0,
					externalParentCount: 44,
				},
				{ entryService: "cli", traceCount: 22_000, rootlessCount: 0, sampledRootlessCount: 0 },
			]),
			inboundRoutes: [
				{ serviceName: "api", route: "/mcp", traceCount: 9 },
				{ serviceName: "api", route: "/oauth/token", traceCount: 1 },
			],
		})

		it("keeps them out of TRC-01 and TRC-02", () => {
			expect.soft(check(external, "TRC-01").status).toBe("pass")
			expect.soft(check(external, "TRC-02").status).toBe("pass")

			{
				// reports them as info, naming the routes they arrive on
				const result = check(external, "TRC-04")
				expect.soft(result.status).toBe("fail")
				expect.soft(result.severity).toBe("info")
				expect.soft(result.affected).toEqual([
					{
						kind: "service",
						name: "api",
						note: "44 traces started by an outside caller, mostly via `/mcp`, `/oauth/token`; your instrumented services call it too, so the missing caller may be one of yours",
					},
				])
				expect
					.soft(result.detail)
					.toContain("an upstream service of yours that is not exporting spans")
			}
			{
				// never quotes a query string, and omits the in-org hint when no instrumented service calls it
				const report = traces({
					rootless: withOrgTotals([
						{
							entryService: "auth",
							traceCount: 100,
							rootlessCount: 5,
							sampledRootlessCount: 0,
							externalParentCount: 5,
						},
					]),
					inboundRoutes: [
						{ serviceName: "auth", route: "/cb?code=s3cr3t&state=xyz", traceCount: 5 },
					],
				})
				expect
					.soft(check(report, "TRC-04").affected[0]?.note)
					.toBe("5 traces started by an outside caller, mostly via `/cb`")
			}
			{
				// names only services with at least three such traces and counts the rest
				const row = (entryService: string, externalParentCount: number) => ({
					entryService,
					traceCount: 1_000,
					rootlessCount: externalParentCount,
					sampledRootlessCount: 0,
					externalParentCount,
				})
				// One rootless trace stays one, however many of its spans continue the caller.
				const sparse = traces({
					rootless: withOrgTotals([row("web", 1), row("alerting", 1)]),
					orphans: [
						{
							serviceName: "web",
							childCount: 19,
							orphanCount: 9,
							sampledOrphanCount: 0,
							externalParentCount: 9,
							sampleTraceIds: [],
						},
					],
				})
				expect.soft(check(sparse, "TRC-04").status).toBe("pass")
				const result = check(
					traces({ rootless: withOrgTotals([row("api", 69), row("web", 1), row("alerting", 1)]) }),
					"TRC-04",
				)
				expect.soft(Arr.map(result.affected, (entity) => entity.name)).toEqual(["api"])
				expect.soft(result.detail).toContain("2 other services see fewer than 3 such traces each.")
			}
		})
	})

	describe("TRC-02 — rootless traces", () => {
		const rootless = (
			...rows: ReadonlyArray<
				readonly [service: string, traces: number, rootless: number, sampled?: number]
			>
		) =>
			traces({
				rootless: withOrgTotals(
					Arr.map(rows, ([entryService, traceCount, rootlessCount, sampledRootlessCount = 0]) => ({
						entryService,
						traceCount,
						rootlessCount,
						sampledRootlessCount,
					})),
				),
			})

		it("names a service only on three or more sampled rootless traces", () => {
			{
				const result = check(rootless(["api", 9_000, 30], ["web", 7, 1]), "TRC-02")
				expect.soft(Arr.map(result.affected, (entity) => entity.name)).toEqual(["api"])
				expect
					.soft(result.detail)
					.toContain("1 other service loses a root on too few sampled traces to name.")
			}

			// passes with a single trace that lacks a root
			expect.soft(check(rootless(["api", 9_000, 1]), "TRC-02").status).toBe("pass")

			{
				// is info for two or more rootless traces at or below 0.1%
				const report = rootless(["api", 9_000, 10], ["web", 1_000, 0])
				const result = check(report, "TRC-02")
				expect.soft(result.status).toBe("fail")
				expect.soft(result.severity).toBe("info")
				expect.soft(result.detail).toContain("0.1% of traces have no root span: 10 of 10000 traces")
				expect.soft(report.summary.info).toBe(1)
			}
			{
				// warns above 0.1% of traces, measured across the whole org
				// 0.5% of api's own traces, but 0.25% of the org's: the org-wide rate picks the tier.
				const report = rootless(["api", 4_000, 20], ["web", 4_000, 0])
				const result = check(report, "TRC-02")
				expect.soft(result.status).toBe("fail")
				expect.soft(result.severity).toBe("warn")
				expect.soft(result.detail).toContain("0.25% of traces have no root span: 20 of 8000 traces")
				expect.soft(Arr.map(result.affected, (entity) => entity.name)).toEqual(["api"])
				expect
					.soft(result.affected[0]?.note)
					.toBe("0.5% of traces starting here have no root (20 of 4000)")
				expect.soft(report.summary.warn).toBe(1)
			}
			{
				// stays at warn above 1% of traces
				const report = rootless(["worker", 500, 500], ["api", 5_000, 30], ["cli", 40_000, 3])
				const result = check(report, "TRC-02")
				expect.soft(result.severity).toBe("warn")
				expect.soft(result.detail).toContain("1.2% of traces")
				expect
					.soft(Arr.map(result.affected, (entity) => entity.name))
					.toEqual(["worker", "api", "cli"])
				expect.soft(report.summary.critical).toBe(0)
				expect.soft(report.summary.warn).toBe(1)
			}
			{
				// does not fail or name a service on fewer than 50 sampled traces
				// A thin sample (3 of 15) flips between runs, so it is no evidence on its own.
				const result = check(rootless(["ingest", 2_000, 0], ["electric-sync", 15, 3]), "TRC-02")
				expect.soft(result.status).toBe("pass")
			}
			{
				// still counts an under-sampled service toward the org-wide rate
				const result = check(rootless(["api", 9_000, 4], ["web", 30, 5]), "TRC-02")
				expect.soft(result.status).toBe("fail")
				expect.soft(result.detail).toContain("9 of 9030 traces")
				expect.soft(Arr.map(result.affected, (entity) => entity.name)).toEqual(["api"])
				expect
					.soft(result.detail)
					.toContain("1 other service loses a root on too few sampled traces to name.")
			}
		})

		it("rates the whole org, including services past the row cap", () => {
			{
				// The query returned only api; the org totals also count 90,000 healthy traces it cut.
				const api = {
					entryService: "api",
					traceCount: 10_000,
					rootlessCount: 200,
					sampledRootlessCount: 0,
					orgTraceCount: 100_000,
					orgRootlessCount: 200,
					orgSampledRootlessCount: 0,
					externalParentCount: 0,
					orgExternalParentCount: 0,
				}
				const report = traces({ rootless: [api] })
				const result = check(report, "TRC-02")
				expect.soft(result.severity).toBe("warn")
				expect.soft(result.detail).toContain("0.2% of traces have no root span: 200 of 100000 traces")
			}

			// does not count traces whose root the sampler dropped
			expect.soft(check(rootless(["api", 1_000, 50, 50]), "TRC-02").status).toBe("pass")

			{
				// scales sampled counts and says they come from a trace sample
				const report = traces({
					traceSampleModulus: 4,
					rootless: withOrgTotals([
						{ entryService: "api", traceCount: 1_000, rootlessCount: 5, sampledRootlessCount: 0 },
					]),
				})
				const result = check(report, "TRC-02")
				// Leads with the rate; counts are scaled up and labelled as an estimate, never exact.
				expect
					.soft(result.detail)
					.toContain(
						"0.5% of traces have no root span: about 20 traces an hour, estimated from a 1-in-4 trace sample",
					)
				expect.soft(result.affected[0]?.note).toContain("(5 of 1000 in a 1-in-4 sample)")
			}

			// warns, not escalates, at exactly 1% of traces
			expect.soft(check(rootless(["api", 1_000, 10]), "TRC-02").severity).toBe("warn")

			{
				// blames upstream when every service's traces arrive without a root
				const result = check(rootless(["api", 800, 800], ["checkout", 800, 796]), "TRC-02")
				expect.soft(result.severity).toBe("warn")
				expect.soft(result.detail).toContain("created upstream of your instrumented services")
				expect.soft(Arr.map(result.affected, (entity) => entity.name)).toEqual(["api", "checkout"])
			}
		})
	})
})

describe("services Maple writes itself", () => {
	const identity = (
		serviceName: string,
		over: Partial<WarehouseAuditInputs["services"][number]> = {},
	): WarehouseAuditInputs["services"][number] => ({
		serviceName,
		namespaces: [],
		environments: [],
		sdkLanguages: [],
		...over,
	})
	const noEntrySpans = (serviceName: string) => ({
		...healthyServiceSpans,
		serviceName,
		serverCount: 0,
		consumerCount: 0,
		noEnvCount: 900,
		spanNameCount: 9_000,
	})

	it("never blames the user for uptime checks, CI traces or pulled integration data", () => {
		{
			const report = telemetry({
				services: [
					...healthyWarehouse.services,
					identity("maple-uptime", { namespaces: ["maple-services"] }),
					identity("github-actions"),
					identity("synthetic-probe", { namespaces: ["maple-services"] }),
				],
				serviceUsage: [
					...healthyWarehouse.serviceUsage,
					{ serviceName: "maple-uptime", logCount: 0, traceCount: 1_500, metricCount: 0 },
					{ serviceName: "github-actions", logCount: 0, traceCount: 600, metricCount: 0 },
				],
				spanShape: [
					healthyServiceSpans,
					noEntrySpans("maple-uptime"),
					noEntrySpans("github-actions"),
					noEntrySpans("synthetic-probe"),
				],
				logSeverity: [
					...healthyWarehouse.logSeverity,
					{ serviceName: "cloudflare-worker/api", severityText: "log", logCount: 50 },
				],
			})
			for (const id of ["LOG-01", "RES-03", "NAME-02", "STAT-04", "LOG-04"]) {
				expect.soft(check(report, id).status).toBe("pass")
			}
		}
		{
			// rates rootless traces without Maple's services in the org totals
			const report = telemetry({
				traceCompleteness: {
					...healthyWarehouse.traceCompleteness!,
					rootless: withOrgTotals([
						{ entryService: "api", traceCount: 1_000, rootlessCount: 1, sampledRootlessCount: 0 },
						{
							entryService: "maple-uptime",
							traceCount: 1_000,
							rootlessCount: 900,
							sampledRootlessCount: 0,
						},
					]),
				},
			})
			expect.soft(check(report, "TRC-02").status).toBe("pass")
		}

		// classifies by namespace, name, integration prefix, SDK language and environment
		expect.soft(classifyService("maple-uptime", undefined)).toBe("maple")
		expect
			.soft(classifyService("probe", identity("probe", { namespaces: ["maple-services"] })))
			.toBe("maple")
		expect.soft(classifyService("cloudflare-queue/abc", undefined)).toBe("maple")
		expect.soft(classifyService("web", identity("web", { sdkLanguages: ["webjs"] }))).toBe("client")
		expect.soft(classifyService("ios", identity("ios", { sdkLanguages: ["swift"] }))).toBe("client")
		expect.soft(classifyService("cli", identity("cli", { environments: ["cli"] }))).toBe("client")
		expect
			.soft(classifyService("status", identity("status", { environments: ["pr-2404", "pr-2419"] })))
			.toBe("preview")
		expect
			.soft(
				classifyService(
					"api",
					identity("api", { environments: ["production", "pr-2419"], sdkLanguages: ["nodejs"] }),
				),
			)
			.toBe("app")
		expect.soft(classifyService("node-cadvisor", undefined)).toBe("app")
	})
})

it("quoteSafely", () => {
	// masks credentials and opaque tokens but keeps ordinary words
	expect
		.soft(quoteSafely("login failed password=hunter2 for user"))
		.toBe("login failed password=[redacted] for user")
	expect.soft(quoteSafely("Authorization: Bearer abc.def")).toContain("[redacted]")
	expect
		.soft(quoteSafely("connecting to postgres://admin:s3cret@db:5432"))
		.toBe("connecting to postgres://[redacted]@db:5432")
	expect.soft(quoteSafely("key sk_live_51HxQ2abcdEFGH12345678 loaded")).toBe("key [redacted] loaded")
	expect
		.soft(quoteSafely("CancellationReviewQueue.processMessage started"))
		.toBe("CancellationReviewQueue.processMessage started")

	// redacts credentials in log messages
	for (const [raw, expected] of [
		["refresh_token=abc123def", "refresh_token=[redacted]"],
		["auth_token=zz9 ok", "auth_token=[redacted] ok"],
		["client_secret: hunter2x", "client_secret: [redacted]"],
		["GET /cb?access_token=ab12cd&x=1", "GET /cb?access_token=[redacted]&x=1"],
		["Authorization: Basic dXNlcjpw", "Authorization: [redacted]"],
		["proxy-authorization=Bearer abc", "proxy-authorization=[redacted]"],
		['{"password":"hunter2"}', '{"password":"[redacted]"}'],
		["x-api-key: k1 sent", "x-api-key: [redacted] sent"],
		["db_credentials=u:p", "db_credentials=[redacted]"],
	] as const) {
		expect.soft(quoteSafely(raw), raw).toBe(expected)
	}

	// preserves text that resembles a credential without containing one
	for (const raw of [
		// Plural `tokens` is a usage count, not a credential.
		"usage output_tokens=40 input_tokens=12",
		"tokens used: 40",
		"secret santa draw finished",
		"basic auth disabled for /health",
	]) {
		expect.soft(quoteSafely(raw), raw).toBe(raw)
	}
})
