import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, AlertRuleStates, type AlertDestinationRow } from "@maple/db/tables"
import {
	AlertDestinationDocument,
	AlertDestinationStoredConfigInvalidError,
	AlertDestinationType as AlertDestinationTypeSchema,
	AlertDestinationsListResponse,
	AlertEvaluationErrorKind,
	AlertRulesListResponse,
	MANAGED_SIGNAL_TYPES,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { Array as Arr, Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { Database, type DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { rowToRuleDocument, selectStoredAlertRules, type RuleEvaluationState } from "./AlertRuleModel"
import { DestinationPublicConfigSchema, type DestinationPublicConfig } from "./AlertDestinationHydration"

const decodeErrorKindOption = Schema.decodeUnknownOption(AlertEvaluationErrorKind)
interface EvaluationStateRow {
	readonly ruleId: string
	readonly lastError: string | null
	readonly lastErrorKind: string | null
	readonly lastEvaluatedAt: number | null
}

// evaluatedAt is the newest tick across every group row (anomaly `__total__` heartbeats included).
// The error comes from the newest row still carrying one; a successful tick clears its row's error.
const evaluationStatesByRule = (rows: ReadonlyArray<EvaluationStateRow>) => {
	const evaluatedAtByRule = new Map<string, number>()
	const errorRowByRule = new Map<string, EvaluationStateRow>()
	for (const state of rows) {
		const at = state.lastEvaluatedAt
		const newest = evaluatedAtByRule.get(state.ruleId)
		if (at !== null && (newest === undefined || at > newest)) evaluatedAtByRule.set(state.ruleId, at)
		if (state.lastError === null) continue
		const existing = errorRowByRule.get(state.ruleId)
		if (existing === undefined || (at ?? 0) > (existing.lastEvaluatedAt ?? 0)) {
			errorRowByRule.set(state.ruleId, state)
		}
	}
	const ruleIds = new Set([...evaluatedAtByRule.keys(), ...errorRowByRule.keys()])
	return new Map<string, RuleEvaluationState>(
		Arr.map(Arr.fromIterable(ruleIds), (ruleId) => {
			const errorRow = errorRowByRule.get(ruleId)
			return [
				ruleId,
				{
					error: errorRow?.lastError ?? null,
					errorKind:
						errorRow === undefined
							? null
							: Option.getOrNull(decodeErrorKindOption(errorRow.lastErrorKind)),
					evaluatedAt: evaluatedAtByRule.get(ruleId) ?? null,
				},
			]
		}),
	)
}

export const makeRuleReads = (database: DatabaseApi) => {
	const dbExecute = makeDbExecute(database, "AlertRulesService", makePersistenceError)
	const loadEvaluationStates = Effect.fn("AlertRulesService.loadEvaluationStates")(function* (
		orgId: OrgId,
		ruleId?: AlertRuleId,
	) {
		const stateRows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertRuleStates)
					.select("ruleId", "lastError", "lastErrorKind", "lastEvaluatedAt")
					.where(($) =>
						ruleId === undefined ? [$.orgId.eq(orgId)] : [$.orgId.eq(orgId), $.ruleId.eq(ruleId)],
					),
			),
		)
		return evaluationStatesByRule(stateRows)
	})

	const listRules = Effect.fn("AlertRulesService.listRules")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				// Monitors' backing rules are managed through the monitor, so the rule list hides them.
				selectStoredAlertRules()
					.where(($) => [$.orgId.eq(orgId), $.signalType.notIn(...MANAGED_SIGNAL_TYPES)])
					.orderBy(["createdAt", "desc"], ["id", "desc"]),
			),
		)
		const stateByRule = yield* loadEvaluationStates(orgId)
		const rules = yield* Effect.forEach(rows, (row) => rowToRuleDocument(row, stateByRule.get(row.id)))
		return new AlertRulesListResponse({ rules })
	})

	return { listRules, loadEvaluationStates }
}

export const decodeAlertDestinationIdSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.id)
const decodeAlertDestinationTypeSync = Schema.decodeUnknownSync(AlertDestinationTypeSchema)

const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const isoFromMs = (ms: number) => decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

const decodePublicConfig = (
	row: AlertDestinationRow,
): Effect.Effect<DestinationPublicConfig, AlertDestinationStoredConfigInvalidError> =>
	Schema.decodeUnknownEffect(DestinationPublicConfigSchema)(row.configJson).pipe(
		Effect.mapError(
			(cause) =>
				new AlertDestinationStoredConfigInvalidError({
					message: "Stored destination config is invalid",
					destinationId: row.id,
					component: "public_config",
					cause,
				}),
		),
	)

export const destinationDocumentFromRow = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): AlertDestinationDocument =>
	new AlertDestinationDocument({
		id: decodeAlertDestinationIdSync(row.id),
		name: row.name,
		type: decodeAlertDestinationTypeSync(row.type),
		enabled: row.enabled,
		summary: publicConfig.summary,
		channelLabel: publicConfig.channelLabel,
		memberUserIds: publicConfig.memberUserIds != null ? [...publicConfig.memberUserIds] : null,
		...Option.match(Option.fromUndefinedOr(publicConfig.chatConnector), {
			onNone: () => undefined,
			onSome: (chatConnector) => ({ chatConnector }),
		}),
		...Option.match(Option.fromUndefinedOr(publicConfig.chatWorkspaceId), {
			onNone: () => undefined,
			onSome: (chatWorkspaceId) => ({ chatWorkspaceId }),
		}),
		...Option.match(Option.fromUndefinedOr(publicConfig.linearTeamId), {
			onNone: () => undefined,
			onSome: (linearTeamId) => ({ linearTeamId }),
		}),
		lastTestedAt: row.lastTestedAt == null ? null : isoFromMs(row.lastTestedAt),
		lastTestError: row.lastTestError,
		consecutiveFailures: row.consecutiveFailures,
		lastFailureAt: row.lastFailureAt == null ? null : isoFromMs(row.lastFailureAt),
		disabledAt: row.disabledAt == null ? null : isoFromMs(row.disabledAt),
		disabledReason: row.disabledReason,
		createdAt: isoFromMs(row.createdAt),
		updatedAt: isoFromMs(row.updatedAt),
	})

export const rowToDestinationDocument = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): Effect.Effect<AlertDestinationDocument, AlertDestinationStoredConfigInvalidError> =>
	Effect.try({
		try: () => destinationDocumentFromRow(row, publicConfig),
		catch: (cause) =>
			new AlertDestinationStoredConfigInvalidError({
				message: "Stored destination document is invalid",
				destinationId: row.id,
				component: "document",
				cause,
			}),
	})

export const makeDestinationList = (database: DatabaseApi) => {
	const dbExecute = makeDbExecute(database, "AlertDestinationsService", makePersistenceError)
	return Effect.fn("AlertDestinationsService.listDestinations")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDestinations)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.orderBy(["createdAt", "desc"], ["id", "desc"]),
			),
		)
		const destinations = yield* Effect.forEach(rows, (row) =>
			Effect.flatMap(decodePublicConfig(row), (config) => rowToDestinationDocument(row, config)),
		)
		return new AlertDestinationsListResponse({ destinations })
	})
}

// The checklist grants a reward. A malformed row must fail the same way it
// does in the public lists, even if another row is valid.
export class AlertSetupReads extends Context.Service<AlertSetupReads>()(
	"@maple/backend/services/alerts/AlertSetupReads",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const { listRules } = makeRuleReads(database)
			const listDestinations = makeDestinationList(database)
			return {
				ruleCount: (orgId: OrgId) =>
					listRules(orgId).pipe(Effect.map((response) => response.rules.length)),
				destinationCount: (orgId: OrgId) =>
					listDestinations(orgId).pipe(Effect.map((response) => response.destinations.length)),
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
