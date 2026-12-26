import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
export { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { MigrationAgents } from "@maple/db/tables"
import type { ApiKeyId, OrgId } from "@maple/domain/http"
import { MigrationId, UserId } from "@maple/primitives"
import { Effect, Layer, Schema } from "effect"
import { AnomalyDetectionService } from "@maple/backend-alerting/AnomalyDetectionService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { ApiV2RateLimiter } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"

// Test-only stubs for the v2 HTTP harnesses. Each harness builds an API of only
// the groups it exercises and provides those groups' services itself.

/**
 * An empty workspace directory: the audit log falls back to rendering ids,
 * which is the same shape a self-hosted deployment without Clerk sees.
 */
export const OrgMembersServiceStubLayer = Layer.succeed(OrgMembersService, {
	listMembers: () => Effect.succeed([]),
	listOrganizationsOf: () => Effect.succeed([]),
	listMemberActivity: () => Effect.succeed([]),
	resolveMembers: () => Effect.succeed([]),
})

const die = () => Effect.die(new Error("This service is not available in this test harness"))

/** For a harness that mounts the device routes and sends no push: every method is a defect. */
export const MobilePushServiceUnusedLayer = Layer.succeed(MobilePushService, {
	notifyIncident: () => Effect.die("MobilePushService is not part of this test"),
	notifyIncidentDigest: () => Effect.die("MobilePushService is not part of this test"),
	pageMember: () => Effect.die("MobilePushService is not part of this test"),
	testPage: () => Effect.die("MobilePushService is not part of this test"),
	refreshWidgets: () => Effect.die("MobilePushService is not part of this test"),
})

export const ApiV2RateLimiterAllowAllLayer = Layer.succeed(ApiV2RateLimiter, {
	check: () => Effect.succeed("allowed" as const),
})

/** Makes the key one that a migration's prompt handed to a coding agent. */
export const giveToMigration = (orgId: OrgId, apiKeyId: ApiKeyId) =>
	Effect.flatMap(Database, (database) =>
		database.execute((db) =>
			db.run(
				PG.insertInto(MigrationAgents).values({
					id: `agent-${apiKeyId}`,
					orgId,
					migrationId: Schema.decodeSync(MigrationId)("11111111-1111-4111-8111-111111111111"),
					createdBy: Schema.decodeSync(UserId)("user_migration"),
					codeHash: `hash-${apiKeyId}`,
					codeExpiresAt: 0,
					apiKeyId,
					createdAt: 0,
				}),
			),
		),
	)

/** Synchronous stub for non-Effect-returning service methods (e.g. `asExecutor`). */
const dieSync = (): never => {
	throw new Error("This service method is not available in this test harness")
}

/** Inert stubs for the services behind the investigations, anomalies, error issues and organization groups. */
export const Phase1ResourceStubsLayer = Layer.mergeAll(
	Layer.succeed(InvestigationService, {
		listInvestigations: die,
		getInvestigation: die,
		createInvestigation: die,
		createAndStartInvestigation: die,
		restartInvestigation: die,
		updateStatus: die,
		submitDiagnosis: die,
		recordProgress: die,
		failInvestigation: die,
	}),
	Layer.succeed(AnomalyDetectionService, {
		runTick: die(),
		listIncidents: die,
		countIncidentsByService: die,
		getIncident: die,
		resolveIncidentManually: die,
		setIncidentIssue: die,
		getIncidentTimeseries: die,
		getSettings: die,
		updateSettings: die,
	}),
	Layer.succeed(ErrorIssueReadModelsService, {
		listIssues: die,
		countOpenIssuesByService: die,
		countIssues: die,
		getIssue: die,
		listIssueAffectedUsers: die,
		listIssueIncidents: die,
		listOpenIncidents: die,
		findIncident: die,
		listIncidentsOfIssues: die,
	}),
	Layer.succeed(ErrorsService, {
		transitionIssue: die,
		claimIssue: die,
		proposeFix: die,
		recordAnomalyLinkEvent: die,
		runTick: die(),
	}),
	Layer.succeed(ErrorIssueWorkflowService, {
		rowToIssue: dieSync,
		requireIssue: die,
		issuesWithOpenIncidents: die,
		hydrateIssueRows: die,
		hydrateIssue: die,
		recordEvent: die,
		buildEvent: dieSync,
		recordEventAudit: die,
		fingerprintHashesOf: die,
		applyTransitionInTx: die,
		applyTransition: die,
		heartbeatIssue: die,
		releaseIssue: die,
		setSeverity: die,
		commentOnIssue: die,
		listIssueEvents: die,
	}),
	Layer.succeed(ErrorIssueMergeService, {
		mergeIssues: die,
		unmergeIssue: die,
		detachFingerprint: die,
	}),
	Layer.succeed(ErrorActorsService, {
		registerAgent: die,
		listAgents: die,
		lookupActor: die,
		ensureUserActor: die,
		ensureSystemActor: die,
		ensureAgentActor: die,
		touchActor: die,
		collectActorDocs: die,
		findOwnedAgentActor: die,
	}),
	Layer.succeed(OrganizationService, {
		create: die,
		chooseRegion: die,
		retrieve: die,
	}),
)

export const WarehouseServiceStubLayer = Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub())

export const TelemetryServiceStubsLayer = Layer.mergeAll(
	Layer.succeed(QueryEngineService, {
		execute: die,
		evaluate: die,
		evaluateSeries: die,
		cachedDirect: die,
	}),
)
