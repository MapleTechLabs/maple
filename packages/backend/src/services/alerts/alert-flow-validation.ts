/**
 * Alert flow graph validation (structure, org-scoped references, and feature-flag gating)
 * shared by `AlertFlowsService` and `AlertFlowBacktestService` so backtesting does not have to
 * instantiate the full flow CRUD and incident-cleanup service.
 */
import { flowRuleIds, summarizeFlow, validateFlowGraph } from "@maple/alerting-core/flows"
import {
	AlertFlowInvalidError,
	type AlertFlowIssue,
	AlertFlowsDisabledError,
	AlertFlowValidationResult,
	type AlertFlowGraph,
	type AlertPersistenceError,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, AlertRules, EscalationChains, StatusPageComponents } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { Array as Arr, Effect } from "effect"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"
import type { OrganizationFeatureFlagsServiceApi } from "@maple/backend/services/org/OrganizationFeatureFlagsService"

type FlowDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

export const flowIssue = (code: string, message: string, nodeId?: string): AlertFlowIssue => ({
	code,
	message,
	node_id: nodeId ?? null,
})

export interface AlertFlowNames {
	readonly rules: ReadonlyMap<string, string>
	readonly destinations: ReadonlyMap<string, string>
	readonly chains: ReadonlyMap<string, string>
	/** Components by id, with the page each belongs to. */
	readonly components: ReadonlyMap<string, string>
}

const referencedIds = (graph: AlertFlowGraph) => ({
	ruleIds: flowRuleIds(graph),
	destinationIds: Arr.dedupe(
		Arr.flatMap(graph.nodes, (node) => (node.kind === "notify" ? node.destination_ids : [])),
	),
	chainIds: Arr.dedupe(
		Arr.flatMap(graph.nodes, (node) => (node.kind === "page" ? [node.escalation_chain_id] : [])),
	),
	componentIds: Arr.dedupe(
		Arr.flatMap(graph.nodes, (node) => (node.kind === "status_page" ? [node.component_id] : [])),
	),
})

/** Names of everything the graph references that exists in the org; a missing id is absent. */
export const loadAlertFlowNames = (db: MapleDb, orgId: OrgId, graph: AlertFlowGraph) =>
	Effect.gen(function* () {
		const ids = referencedIds(graph)
		const none = Effect.succeed<ReadonlyArray<{ readonly id: string; readonly name: string }>>([])
		const [rules, destinations, chains, components] = yield* Effect.all([
			Arr.isReadonlyArrayNonEmpty(ids.ruleIds)
				? db.run(
						PG.from(AlertRules)
							.select(($) => ({ id: $.id, name: $.name }))
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids.ruleIds)]),
					)
				: none,
			Arr.isReadonlyArrayNonEmpty(ids.destinationIds)
				? db.run(
						PG.from(AlertDestinations)
							.select(($) => ({ id: $.id, name: $.name }))
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids.destinationIds)]),
					)
				: none,
			Arr.isReadonlyArrayNonEmpty(ids.chainIds)
				? db.run(
						PG.from(EscalationChains)
							.select(($) => ({ id: $.id, name: $.name }))
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids.chainIds)]),
					)
				: none,
			Arr.isReadonlyArrayNonEmpty(ids.componentIds)
				? db.run(
						PG.from(StatusPageComponents)
							.select(($) => ({ id: $.id, name: $.pageId }))
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids.componentIds)]),
					)
				: none,
		])
		const toMap = (rows: ReadonlyArray<{ readonly id: string; readonly name: string }>) =>
			new Map(Arr.map(rows, (row) => [row.id, row.name] as const))
		return {
			rules: toMap(rules),
			destinations: toMap(destinations),
			chains: toMap(chains),
			components: toMap(components),
		} satisfies AlertFlowNames
	})

/** Structural issues from the graph, plus every reference the org does not have. */
export const checkAlertFlowGraph = (graph: AlertFlowGraph, names: AlertFlowNames) => {
	const structure = validateFlowGraph(graph)
	const issues: Array<AlertFlowIssue> = Arr.map(structure.issues, (i) =>
		flowIssue(i.code, i.message, i.nodeId),
	)
	for (const node of graph.nodes) {
		if (node.kind === "signal" && !names.rules.has(node.rule_id))
			issues.push(
				flowIssue(
					"unknown_rule",
					`"${node.id}" reads rule ${node.rule_id}, which does not exist.`,
					node.id,
				),
			)
		if (node.kind === "notify")
			for (const id of node.destination_ids)
				if (!names.destinations.has(id))
					issues.push(
						flowIssue(
							"unknown_destination",
							`"${node.id}" notifies destination ${id}, which does not exist.`,
							node.id,
						),
					)
		if (node.kind === "page" && !names.chains.has(node.escalation_chain_id))
			issues.push(
				flowIssue(
					"unknown_chain",
					`"${node.id}" pages escalation chain ${node.escalation_chain_id}, which does not exist.`,
					node.id,
				),
			)
		if (node.kind === "status_page" && names.components.get(node.component_id) !== node.status_page_id)
			issues.push(
				flowIssue(
					"unknown_component",
					`"${node.id}" sets component ${node.component_id}, which is not on that status page.`,
					node.id,
				),
			)
	}
	return {
		issues,
		warnings: Arr.map(structure.warnings, (w) => flowIssue(w.code, w.message, w.nodeId)),
		summary: summarizeFlow(graph, {
			rule: (id) => names.rules.get(id),
			destination: (id) => names.destinations.get(id),
			chain: (id) => names.chains.get(id),
		}),
	}
}

export const requireAlertFlowsEnabled = Effect.fn("AlertFlowsService.requireEnabled")(function* (
	featureFlags: OrganizationFeatureFlagsServiceApi,
	orgId: OrgId,
) {
	const flags = yield* featureFlags.flags(orgId)
	if (!flags.alertFlows)
		return yield* new AlertFlowsDisabledError({
			message: "Alert flows are not enabled for this organization.",
		})
})

export const requireValidAlertFlow = (db: MapleDb, orgId: OrgId, graph: AlertFlowGraph) =>
	Effect.gen(function* () {
		const names = yield* loadAlertFlowNames(db, orgId, graph)
		const checked = checkAlertFlowGraph(graph, names)
		if (Arr.isReadonlyArrayNonEmpty(checked.issues))
			return yield* new AlertFlowInvalidError({
				message: `The flow has ${checked.issues.length} problem${checked.issues.length === 1 ? "" : "s"}: ${Arr.join(
					Arr.map(checked.issues, (i) => i.message),
					" ",
				)}`,
				issues: checked.issues,
			})
		return names
	})

/** Structure and org-scoped references, gated by the org's `alertFlows` rollout flag. */
export const validateAlertFlow = (
	dbExecute: FlowDbExecute,
	featureFlags: OrganizationFeatureFlagsServiceApi,
	orgId: OrgId,
	graph: AlertFlowGraph,
) =>
	Effect.gen(function* () {
		yield* requireAlertFlowsEnabled(featureFlags, orgId)
		const names = yield* dbExecute((db) => loadAlertFlowNames(db, orgId, graph))
		const checked = checkAlertFlowGraph(graph, names)
		return new AlertFlowValidationResult({
			valid: Arr.isReadonlyArrayEmpty(checked.issues),
			issues: checked.issues,
			warnings: checked.warnings,
			summary: checked.summary,
		})
	})
