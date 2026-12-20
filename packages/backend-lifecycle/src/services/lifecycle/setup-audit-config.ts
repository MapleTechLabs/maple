import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertRules,
	AlertRuleStates,
	AnomalyDetectorSettings,
	CloudflareAnalyticsState,
	Dashboards,
	ErrorNotificationPolicies,
	OAuthConnections,
	OrgClickHouseSettings,
	OrgIngestAttributeMappings,
	OrgIngestSamplingPolicies,
	OrgOnboardingState,
	OrgRecommendationIssues,
	ScrapeTargets,
	VcsRepositories,
} from "@maple/db/tables"
import { loadClickHouseSchema } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import type { OrgId } from "@maple/primitives"
import { SetupAuditUnavailableError } from "@maple/domain/setup-audit"
import { alertRuleIntervalMinutes } from "@maple/query-engine"
import { Array as Arr, Effect, Option, Schema } from "effect"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { IntegrationInventoryServiceApi } from "@maple/backend-integrations/IntegrationInventoryService"
import type { ConfigAuditInputs } from "./setup-audit"

// Only the field read here, leniently: a tier list in an older or newer shape still names its chains.
const decodeTierChainIds = Schema.decodeUnknownOption(
	Schema.Array(Schema.Struct({ escalationChainId: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
)

/** Escalation chains a rule's tiers start. */
const tierEscalationChainIds = (thresholdsJson: unknown): ReadonlyArray<string> =>
	Option.match(decodeTierChainIds(thresholdsJson), {
		onNone: () => [],
		onSome: (tiers) =>
			Arr.dedupe(Arr.flatMap(tiers, (tier) => Arr.fromNullishOr(tier.escalationChainId))),
	})

export const makeSetupAuditConfigReader = (
	database: DatabaseApi,
	inventory: IntegrationInventoryServiceApi,
) => {
	const dbExecute = makeDbExecute(
		database,
		"SetupAuditService",
		(error) =>
			new SetupAuditUnavailableError({
				message: "Setup audit configuration could not be read",
				operation: "config",
				cause: error,
			}),
	)

	/**
	 * One pass over the org's configuration. Every read is a narrow column projection — the audit
	 * never needs secrets, payloads, or full rows, and keeping the projections narrow is what makes
	 * running ~15 selects per request cheap.
	 */
	return Effect.fn("SetupAuditService.fetchConfigInputs")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			Effect.all(
				{
					onboarding: db.run(
						PG.from(OrgOnboardingState)
							.select("firstDataReceivedAt")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
					rules: db.run(
						PG.from(AlertRules)
							.select(($) => ({
								id: $.id,
								name: $.name,
								enabled: $.enabled,
								destinationIdsJson: $.destinationIdsJson,
								// Read leniently: only each tier's escalation chain matters here.
								thresholdsJson: PG.undecoded($.thresholdsJson),
								windowMinutes: $.windowMinutes,
								evaluationIntervalMinutes: $.evaluationIntervalMinutes,
								slowedIntervalMinutes: $.slowedIntervalMinutes,
								lastScheduledAt: $.lastScheduledAt,
								createdAt: $.createdAt,
							}))
							.where(($) => [$.orgId.eq(orgId)]),
					),
					ruleStates: db.run(
						PG.from(AlertRuleStates)
							.select("ruleId", "lastEvaluatedAt", "lastError")
							.where(($) => [$.orgId.eq(orgId)]),
					),
					destinations: db.run(
						PG.from(AlertDestinations)
							.select(
								"id",
								"name",
								"enabled",
								"lastTestError",
								"consecutiveFailures",
								"disabledAt",
								"disabledReason",
							)
							.where(($) => [$.orgId.eq(orgId)]),
					),
					notificationPolicy: db.run(
						PG.from(ErrorNotificationPolicies)
							.select("enabled", "destinationIdsJson", "environmentRoutesJson")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
					anomalySettings: db.run(
						PG.from(AnomalyDetectorSettings)
							.select("enabled")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
					dashboardRows: db.run(
						PG.from(Dashboards)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId)]),
					),
					sampling: db.run(
						PG.from(OrgIngestSamplingPolicies)
							.select("traceSampleRatio", "alwaysKeepErrorSpans", "alwaysKeepSlowSpansMs")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
					mappings: db.run(
						PG.from(OrgIngestAttributeMappings)
							.select(
								"id",
								"name",
								"enabled",
								"sourceContext",
								"sourceKey",
								"targetKey",
								"operation",
								"updatedAt",
							)
							.where(($) => [$.orgId.eq(orgId)]),
					),
					clickhouse: db.run(
						PG.from(OrgClickHouseSettings)
							.select("syncStatus", "lastSyncError", "schemaVersion")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
					connections: db.run(
						PG.from(OAuthConnections)
							.select("provider", "revokedAt")
							.where(($) => [$.orgId.eq(orgId)]),
					),
					cloudflare: db.run(
						PG.from(CloudflareAnalyticsState)
							.select(
								"dataset",
								"settingsJson",
								"zoneName",
								"enabled",
								"lastSuccessAt",
								"lastErrorAt",
								"lastError",
							)
							.where(($) => [$.orgId.eq(orgId)]),
					),
					repositories: db.run(
						PG.from(VcsRepositories)
							.select("id", "fullName", "syncStatus", "lastSyncError")
							.where(($) => [$.orgId.eq(orgId)]),
					),
					targets: db.run(
						PG.from(ScrapeTargets)
							.select("id", "name", "enabled", "lastScrapeError")
							.where(($) => [$.orgId.eq(orgId)]),
					),
					openRecommendations: db.run(
						PG.from(OrgRecommendationIssues)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId), $.status.eq("open")]),
					),
				},
				{ concurrency: "unbounded" },
			),
		)

		const clickhouseRow = rows.clickhouse[0]
		// Optional: an unreadable inventory drops the inventory-backed checks to a pass, not the audit.
		const integrationInventory = yield* inventory.list(orgId).pipe(
			Effect.tapError((error) =>
				Effect.logWarning("Setup audit could not read integrations", error.message),
			),
			Effect.option,
		)

		const config: ConfigAuditInputs = {
			telemetry: (rows.onboarding[0]?.firstDataReceivedAt ?? null) === null ? "absent" : "present",
			alertRules: Arr.map(rows.rules, (rule) => ({
				id: rule.id,
				name: rule.name,
				enabled: rule.enabled,
				destinationIds: rule.destinationIdsJson ?? [],
				escalationChainIds: tierEscalationChainIds(rule.thresholdsJson),
				windowMinutes: rule.windowMinutes,
				evaluationIntervalMinutes: alertRuleIntervalMinutes(rule),
				lastScheduledAt: rule.lastScheduledAt,
				createdAt: rule.createdAt,
			})),
			alertRuleStates: Arr.map(rows.ruleStates, (state) => ({
				ruleId: state.ruleId,
				lastEvaluatedAt: state.lastEvaluatedAt,
				lastError: state.lastError,
			})),
			alertDestinations: Arr.map(rows.destinations, (destination) => ({
				id: destination.id,
				name: destination.name,
				enabled: destination.enabled,
				lastTestError: destination.lastTestError,
				consecutiveFailures: destination.consecutiveFailures,
				disabledAt: destination.disabledAt,
				disabledReason: destination.disabledReason,
			})),
			errorNotificationPolicy:
				rows.notificationPolicy[0] !== undefined
					? {
							enabled: rows.notificationPolicy[0].enabled,
							destinationIds: Arr.dedupe([
								...(rows.notificationPolicy[0].destinationIdsJson ?? []),
								...Arr.flatMap(
									rows.notificationPolicy[0].environmentRoutesJson ?? [],
									(route) => route.destinationIds,
								),
							]),
						}
					: null,
			anomalyDetector:
				rows.anomalySettings[0] !== undefined ? { enabled: rows.anomalySettings[0].enabled } : null,
			dashboardCount: rows.dashboardRows[0]?.count ?? 0,
			samplingPolicy:
				rows.sampling[0] !== undefined
					? {
							traceSampleRatio: rows.sampling[0].traceSampleRatio,
							alwaysKeepErrorSpans: rows.sampling[0].alwaysKeepErrorSpans,
							alwaysKeepSlowSpansMs: rows.sampling[0].alwaysKeepSlowSpansMs,
						}
					: null,
			attributeMappings: Arr.map(rows.mappings, (mapping) => ({
				id: mapping.id,
				name: mapping.name,
				enabled: mapping.enabled,
				sourceContext: mapping.sourceContext,
				sourceKey: mapping.sourceKey,
				targetKey: mapping.targetKey,
				operation: mapping.operation,
				updatedAt: mapping.updatedAt,
			})),
			clickhouse:
				clickhouseRow !== undefined
					? {
							syncStatus: clickhouseRow.syncStatus,
							lastSyncError: clickhouseRow.lastSyncError,
							schemaVersion: clickhouseRow.schemaVersion,
							// Only an org with its own ClickHouse has a row, so only it loads the schema module.
							expectedSchemaVersion: (yield* loadClickHouseSchema).clickHouseSchemaVersion,
						}
					: null,
			integrations: Arr.map(rows.connections, (connection) => ({
				provider: connection.provider,
				revokedAt: connection.revokedAt,
			})),
			// Datasets disabled by the user are not collected, so a stale error on one is not a finding.
			// Datasets Cloudflare's settings deny stay listed so the check can report them as unavailable.
			cloudflareAnalytics: Arr.map(
				Arr.filter(
					rows.cloudflare,
					(state) => state.enabled || cloudflareDatasetUnavailable(state.settingsJson),
				),
				(state) => ({
					dataset: state.dataset,
					settingsJson: state.settingsJson,
					zoneName: state.zoneName,
					lastSuccessAt: state.lastSuccessAt,
					lastErrorAt: state.lastErrorAt,
					lastError: state.lastError,
				}),
			),
			vcsRepositories: Arr.map(rows.repositories, (repository) => ({
				id: repository.id,
				fullName: repository.fullName,
				syncStatus: repository.syncStatus,
				lastSyncError: repository.lastSyncError,
			})),
			scrapeTargets: Arr.map(rows.targets, (target) => ({
				id: target.id,
				name: target.name,
				enabled: target.enabled,
				lastScrapeError: target.lastScrapeError,
			})),
			openRecommendationCount: rows.openRecommendations[0]?.count ?? 0,
			...(Option.isSome(integrationInventory)
				? { integrationInventory: integrationInventory.value }
				: undefined),
		}
		return config
	})
}
