import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, AlertRuleStates, SmartAlertsSettings } from "@maple/db/tables"
import {
	AlertEvaluationErrorKind,
	AlertRulesListResponse,
	MANAGED_SIGNAL_TYPES,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import {
	decodeAlertDestinationIdSync,
	destinationDocumentFromRow,
	makeDestinationList,
	rowToDestinationDocument,
} from "@maple/backend-notifications/destination-reads"
import { rowToRuleDocument, selectStoredAlertRules, type RuleEvaluationState } from "./AlertRuleModel"

export {
	decodeAlertDestinationIdSync,
	destinationDocumentFromRow,
	makeDestinationList,
	rowToDestinationDocument,
}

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

// The checklist grants a reward. A malformed row must fail the same way it
// does in the public lists, even if another row is valid.
export class AlertSetupReads extends Context.Service<AlertSetupReads>()(
	"@maple/backend/services/alerts/AlertSetupReads",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "AlertSetupReads", makePersistenceError)
			const { listRules } = makeRuleReads(database)
			const listDestinations = makeDestinationList(database)
			return {
				ruleCount: (orgId: OrgId) =>
					listRules(orgId).pipe(Effect.map((response) => response.rules.length)),
				destinationCount: (orgId: OrgId) =>
					listDestinations(orgId).pipe(Effect.map((response) => response.destinations.length)),
				smartAlertsDestinationCount: (orgId: OrgId) =>
					dbExecute((db) =>
						Effect.gen(function* () {
							const rows = yield* db.run(
								PG.from(SmartAlertsSettings)
									.select("pageDestinationIdsJson", "warningDestinationIdsJson")
									.where(($) => [$.orgId.eq(orgId)])
									.limit(1),
							)
							const row = rows[0]
							if (row === undefined) return 0
							const configured = Arr.dedupe([
								...row.pageDestinationIdsJson,
								...row.warningDestinationIdsJson,
							])
							if (!Arr.isReadonlyArrayNonEmpty(configured)) return 0
							const existing = yield* db.run(
								PG.from(AlertDestinations)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.id.in_(...configured)]),
							)
							return existing.length
						}),
					),
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
