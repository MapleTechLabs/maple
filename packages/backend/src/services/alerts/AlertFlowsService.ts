/**
 * Alert flows: CRUD with versioning, graph validation (structure and references), and run reads.
 * The runner that advances runs is `AlertFlowRunner`. Design: docs/multi-step-alerts-plan.md.
 */
import { flowRuleIds, summarizeFlow, validateFlowGraph } from "@maple/alerting-core/flows"
import { ALERT_FLOW_SHADOW_MODE } from "@maple/domain/alert-flows"
import {
	AlertFlowDocument,
	AlertFlowId as AlertFlowIdSchema,
	AlertFlowInvalidError,
	type AlertFlowIssue,
	AlertFlowNotFoundError,
	type AlertFlowPatchRequest,
	AlertFlowRunDocument,
	AlertFlowRunNotFoundError,
	AlertFlowRunStepDocument,
	AlertFlowsDisabledError,
	type AlertFlowUpsertRequest,
	AlertFlowValidationResult,
	AlertForbiddenError,
	AlertPersistenceError,
	IsoDateTimeString,
	type AlertFlowGraph,
	type AlertFlowId,
	type AlertFlowRunId,
	type AlertRuleId,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertFlows,
	AlertFlowVersions,
	AlertRuleStates,
	AlertRules,
	EscalationChains,
	StatusPageComponents,
	type AlertFlowRow,
	type AlertFlowRunRow,
	type AlertFlowRunStepRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { DateTime, Number as Num, Array as Arr, Context, Effect, Layer, Option, Order, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import * as Policy from "@maple/domain/policy"
import { lockOrgAlertRules, makePersistenceError } from "./alert-persistence"
import { AlertRuntime } from "./AlertRuntime"
import { AlertsService } from "./AlertsService"
import { interruptFlowRun, interruptFlowRunsForFlow } from "./pg-workflow-engine"

export const MAX_FLOWS_PER_ORG = 200
export const MAX_RUNS_PER_PAGE = 100

const decodeFlowIdSync = Schema.decodeUnknownSync(AlertFlowIdSchema)
const decodeIsoSync = Schema.decodeUnknownSync(IsoDateTimeString)
const iso = (ms: number) => decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))

type FlowsError = AlertPersistenceError | AlertFlowsDisabledError

export interface AlertFlowsServiceApi {
	readonly list: (orgId: OrgId) => Effect.Effect<ReadonlyArray<AlertFlowDocument>, FlowsError>
	readonly get: (
		orgId: OrgId,
		flowId: AlertFlowId,
	) => Effect.Effect<AlertFlowDocument, FlowsError | AlertFlowNotFoundError>
	/** Structure and references, without saving. */
	readonly validate: (
		orgId: OrgId,
		graph: AlertFlowGraph,
	) => Effect.Effect<AlertFlowValidationResult, FlowsError>
	readonly create: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertFlowUpsertRequest,
	) => Effect.Effect<AlertFlowDocument, FlowsError | AlertForbiddenError | AlertFlowInvalidError>
	readonly update: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		flowId: AlertFlowId,
		request: AlertFlowPatchRequest,
	) => Effect.Effect<
		AlertFlowDocument,
		FlowsError | AlertForbiddenError | AlertFlowInvalidError | AlertFlowNotFoundError
	>
	/** Cancels the flow's active runs and resolves any open incidents they created. */
	readonly delete: (
		orgId: OrgId,
		permissions: Policy.Grants,
		flowId: AlertFlowId,
	) => Effect.Effect<void, FlowsError | AlertForbiddenError | AlertFlowNotFoundError>
	/** Newest first; `offset` pages back through every run the flow has had. */
	readonly listRuns: (
		orgId: OrgId,
		flowId: AlertFlowId,
		page: { readonly limit: number; readonly offset: number },
	) => Effect.Effect<ReadonlyArray<AlertFlowRunDocument>, FlowsError | AlertFlowNotFoundError>
	readonly getRun: (
		orgId: OrgId,
		runId: AlertFlowRunId,
	) => Effect.Effect<AlertFlowRunDocument, FlowsError | AlertFlowRunNotFoundError>
	readonly cancelRun: (
		orgId: OrgId,
		permissions: Policy.Grants,
		runId: AlertFlowRunId,
	) => Effect.Effect<AlertFlowRunDocument, FlowsError | AlertForbiddenError | AlertFlowRunNotFoundError>
}

const issue = (code: string, message: string, nodeId?: string): AlertFlowIssue => ({
	code,
	message,
	node_id: nodeId ?? null,
})

interface Names {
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
const loadNames = (db: MapleDb, orgId: OrgId, graph: AlertFlowGraph) =>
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
		} satisfies Names
	})

/** Structural issues from the graph, plus every reference the org does not have. */
const checkGraph = (graph: AlertFlowGraph, names: Names) => {
	const structure = validateFlowGraph(graph)
	const issues: Array<AlertFlowIssue> = Arr.map(structure.issues, (i) => issue(i.code, i.message, i.nodeId))
	for (const node of graph.nodes) {
		if (node.kind === "signal" && !names.rules.has(node.rule_id))
			issues.push(
				issue(
					"unknown_rule",
					`"${node.id}" reads rule ${node.rule_id}, which does not exist.`,
					node.id,
				),
			)
		if (node.kind === "notify")
			for (const id of node.destination_ids)
				if (!names.destinations.has(id))
					issues.push(
						issue(
							"unknown_destination",
							`"${node.id}" notifies destination ${id}, which does not exist.`,
							node.id,
						),
					)
		if (node.kind === "page" && !names.chains.has(node.escalation_chain_id))
			issues.push(
				issue(
					"unknown_chain",
					`"${node.id}" pages escalation chain ${node.escalation_chain_id}, which does not exist.`,
					node.id,
				),
			)
		if (node.kind === "status_page" && names.components.get(node.component_id) !== node.status_page_id)
			issues.push(
				issue(
					"unknown_component",
					`"${node.id}" sets component ${node.component_id}, which is not on that status page.`,
					node.id,
				),
			)
	}
	return {
		issues,
		warnings: Arr.map(structure.warnings, (w) => issue(w.code, w.message, w.nodeId)),
		summary: summarizeFlow(graph, {
			rule: (id) => names.rules.get(id),
			destination: (id) => names.destinations.get(id),
			chain: (id) => names.chains.get(id),
		}),
	}
}

type LastRun = AlertFlowDocument["lastRun"]

const toDocument = (row: AlertFlowRow, names: Names, lastRun: LastRun) => {
	const checked = checkGraph(row.graphJson, names)
	return new AlertFlowDocument({
		id: row.id,
		name: row.name,
		description: row.description,
		enabled: row.enabled,
		mode: row.mode,
		version: row.version,
		graph: row.graphJson,
		ruleIds: row.ruleIdsJson,
		summary: checked.summary,
		warnings: checked.warnings,
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
		createdBy: row.createdBy,
		updatedBy: row.updatedBy,
		lastRun,
	})
}

/** Each flow's latest run, in one read (`alert_flow_runs_org_flow_idx`). */
const loadLastRuns = (db: MapleDb, orgId: OrgId, flowIds: ReadonlyArray<AlertFlowId>) =>
	Arr.isReadonlyArrayNonEmpty(flowIds)
		? db
				.run(
					PG.from(AlertFlowRuns)
						.select(($) => ({
							id: $.id,
							flowId: $.flowId,
							status: $.status,
							startedAt: $.startedAt,
						}))
						.distinctOn("flowId")
						.where(($) => [$.orgId.eq(orgId), $.flowId.in_(...flowIds)])
						.orderBy(($) => [
							[$.flowId, "asc"],
							[$.startedAt, "desc"],
							[$.id, "desc"],
						]),
				)
				.pipe(
					Effect.map(
						(rows): ReadonlyMap<string, NonNullable<LastRun>> =>
							new Map(
								Arr.map(rows, (run) => [
									run.flowId,
									{ id: run.id, status: run.status, startedAt: iso(run.startedAt) },
								]),
							),
					),
				)
		: Effect.succeed<ReadonlyMap<string, NonNullable<LastRun>>>(new Map())

export const toRunDocument = (row: AlertFlowRunRow, steps: ReadonlyArray<AlertFlowRunStepRow>) =>
	new AlertFlowRunDocument({
		id: row.id,
		flowId: row.flowId,
		version: row.version,
		mode: row.mode,
		status: row.status,
		groupKey: row.groupKey,
		triggerRuleId: row.triggerRuleId,
		triggerNodeId: row.triggerNodeId,
		incidentId: row.incidentId,
		investigationId: row.investigationId,
		waiting: Arr.map(row.tokensJson.tokens, (token) => ({
			nodeId: token.nodeId,
			wakeAt: iso(token.wakeAtMs),
		})),
		context: row.contextJson,
		steps: Arr.map(
			Arr.sort(
				steps,
				Order.mapInput(Order.Number, (step: AlertFlowRunStepRow) => step.startedAt),
			),
			(step) =>
				new AlertFlowRunStepDocument({
					nodeId: step.nodeId,
					port: step.port,
					outcome: step.outcome,
					detail: step.detail,
					output: step.outputJson,
					startedAt: iso(step.startedAt),
					endedAt: isoOrNull(step.endedAt),
				}),
		),
		startedAt: iso(row.startedAt),
		endedAt: isoOrNull(row.endedAt),
	})

/** How often a cancel re-reads a run a tick claimed between its read and its write. */
const CANCEL_TRIES = 3

export class AlertFlowsService extends Context.Service<AlertFlowsService, AlertFlowsServiceApi>()(
	"@maple/backend/services/alerts/AlertFlowsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const featureFlags = yield* OrganizationFeatureFlagsService
			const alertsOption = yield* Effect.serviceOption(AlertsService)
			const dbExecute = makeDbExecute(database, "AlertFlowsService", makePersistenceError)

			const requireEnabled = Effect.fn("AlertFlowsService.requireEnabled")(function* (orgId: OrgId) {
				const flags = yield* featureFlags.flags(orgId)
				if (!flags.alertFlows)
					return yield* new AlertFlowsDisabledError({
						message: "Alert flows are not enabled for this organization.",
					})
			})

			const requireManage = (permissions: Policy.Grants) =>
				Policy.check(
					permissions,
					"alerts:manage",
					(denial) => new AlertForbiddenError({ message: denial.message }),
				)

			const findRow = (db: MapleDb, orgId: OrgId, flowId: AlertFlowId) =>
				db
					.run(
						PG.from(AlertFlows)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(flowId)])
							.limit(1),
					)
					.pipe(
						Effect.flatMap((rows) =>
							Arr.match(rows, {
								onEmpty: () =>
									Effect.fail(
										new AlertFlowNotFoundError({
											message: "Alert flow not found",
											flowId,
										}),
									),
								onNonEmpty: ([row]) => Effect.succeed(row),
							}),
						),
					)

			const requireValid = (db: MapleDb, orgId: OrgId, graph: AlertFlowGraph) =>
				Effect.gen(function* () {
					const names = yield* loadNames(db, orgId, graph)
					const checked = checkGraph(graph, names)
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

			/**
			 * A disabled or deleted flow's runs are interrupted and woken for the runner to stop:
			 * it resolves their open incidents and cancels them. The attempt bump fences out an act
			 * a tick has in flight.
			 */
			const stopActiveRuns = (
				db: MapleDb,
				orgId: OrgId,
				flowId: AlertFlowId,
				nowMs: number,
				reason: string,
			) =>
				interruptFlowRunsForFlow(db, {
					orgId,
					flowId,
					reason,
					resolveIncident: true,
					nowMs,
				})

			/**
			 * Rules this flow stops reading go back to opening their own incidents. Their breach
			 * episode is cleared unless another enabled flow still reads them, so a later
			 * re-route starts fresh instead of reading a stale episode as still open.
			 */
			const releaseRules = (
				db: MapleDb,
				orgId: OrgId,
				flowId: AlertFlowId,
				released: ReadonlyArray<AlertRuleId>,
			) =>
				Effect.gen(function* () {
					if (Arr.isReadonlyArrayEmpty(released)) return
					const others = yield* db.run(
						PG.from(AlertFlows)
							.select("ruleIdsJson")
							.where(($) => [$.orgId.eq(orgId), $.enabled.eq(true), $.id.neq(flowId)]),
					)
					const stillRouted = new Set(Arr.flatMap(others, (flow) => flow.ruleIdsJson))
					const cleared = Arr.filter(released, (ruleId) => !stillRouted.has(ruleId))
					if (Arr.isReadonlyArrayNonEmpty(cleared))
						yield* db.run(
							PG.update(AlertRuleStates)
								.set({ signalSince: null, signalSeverity: null })
								.where(($) => [$.orgId.eq(orgId), $.ruleId.in_(...cleared)]),
						)
				})

			const list = Effect.fn("AlertFlowsService.list")(function* (orgId: OrgId) {
				return yield* dbExecute((db) =>
					Effect.gen(function* () {
						const rows = yield* db.run(
							PG.from(AlertFlows)
								.select()
								.where(($) => [$.orgId.eq(orgId)])
								.orderBy(["name", "asc"])
								.limit(MAX_FLOWS_PER_ORG),
						)
						// One lookup for every flow's references, not one per flow.
						const names = yield* loadNames(db, orgId, {
							nodes: Arr.flatMap(rows, (row) => row.graphJson.nodes),
							edges: [],
						})
						const lastRuns = yield* loadLastRuns(
							db,
							orgId,
							Arr.map(rows, (row) => row.id),
						)
						return Arr.map(rows, (row) => toDocument(row, names, lastRuns.get(row.id) ?? null))
					}),
				)
			})

			const get = Effect.fn("AlertFlowsService.get")(function* (orgId: OrgId, flowId: AlertFlowId) {
				return yield* dbExecute((db) =>
					Effect.gen(function* () {
						const row = yield* findRow(db, orgId, flowId)
						const names = yield* loadNames(db, orgId, row.graphJson)
						const lastRuns = yield* loadLastRuns(db, orgId, [row.id])
						return toDocument(row, names, lastRuns.get(row.id) ?? null)
					}),
				)
			})

			const validate = Effect.fn("AlertFlowsService.validate")(function* (
				orgId: OrgId,
				graph: AlertFlowGraph,
			) {
				yield* requireEnabled(orgId)
				const names = yield* dbExecute((db) => loadNames(db, orgId, graph))
				const checked = checkGraph(graph, names)
				return new AlertFlowValidationResult({
					valid: Arr.isReadonlyArrayEmpty(checked.issues),
					issues: checked.issues,
					warnings: checked.warnings,
					summary: checked.summary,
				})
			})

			const create = Effect.fn("AlertFlowsService.create")(function* (
				orgId: OrgId,
				userId: UserId,
				permissions: Policy.Grants,
				request: AlertFlowUpsertRequest,
			) {
				yield* requireEnabled(orgId)
				yield* requireManage(permissions)
				const nowMs = yield* runtime.now
				const id = decodeFlowIdSync(runtime.makeUuid())
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Rule and destination deletes take this lock around their reference checks.
							yield* lockOrgAlertRules(db, orgId)
							const existing = yield* db.run(
								PG.from(AlertFlows)
									.select("id")
									.where(($) => [$.orgId.eq(orgId)])
									.limit(MAX_FLOWS_PER_ORG),
							)
							if (existing.length >= MAX_FLOWS_PER_ORG)
								return yield* new AlertFlowInvalidError({
									message: `Organizations may have at most ${MAX_FLOWS_PER_ORG} alert flows`,
									issues: [
										issue(
											"too_many_flows",
											`At most ${MAX_FLOWS_PER_ORG} alert flows per organization.`,
										),
									],
								})
							const names = yield* requireValid(db, orgId, request.graph)
							const [row] = yield* db.run(
								PG.insertInto(AlertFlows)
									.values({
										id,
										orgId,
										name: request.name,
										description: request.description ?? null,
										enabled: request.enabled ?? true,
										mode: request.mode ?? ALERT_FLOW_SHADOW_MODE,
										version: 1,
										graphJson: request.graph,
										ruleIdsJson: flowRuleIds(request.graph),
										createdAt: nowMs,
										updatedAt: nowMs,
										createdBy: userId,
										updatedBy: userId,
									})
									.returning(),
							)
							if (row === undefined)
								return yield* new AlertPersistenceError({
									message: "Alert flow was not created",
								})
							yield* db.run(
								PG.insertInto(AlertFlowVersions).values({
									orgId,
									flowId: id,
									version: 1,
									graphJson: request.graph,
									createdAt: nowMs,
									createdBy: userId,
								}),
							)
							return toDocument(row, names, null)
						}),
					),
				)
			})

			const update = Effect.fn("AlertFlowsService.update")(function* (
				orgId: OrgId,
				userId: UserId,
				permissions: Policy.Grants,
				flowId: AlertFlowId,
				request: AlertFlowPatchRequest,
			) {
				yield* requireManage(permissions)
				const nowMs = yield* runtime.now
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockOrgAlertRules(db, orgId)
							const current = yield* findRow(db, orgId, flowId)
							const graph = request.graph ?? current.graphJson
							// References are checked when the graph changes, the flow is turned on or goes live: a flow
							// whose rule or destination was deleted since must still be renamable and disableable.
							const checksReferences =
								request.graph !== undefined ||
								(request.enabled === true && !current.enabled) ||
								(request.mode === "live" && current.mode !== "live")
							const names = checksReferences
								? yield* requireValid(db, orgId, graph)
								: yield* loadNames(db, orgId, graph)
							const version =
								request.graph === undefined ? current.version : Num.increment(current.version)
							const [row] = yield* db.run(
								PG.update(AlertFlows)
									.set({
										...(request.name === undefined ? undefined : { name: request.name }),
										...(request.description === undefined
											? undefined
											: { description: request.description }),
										...(request.enabled === undefined
											? undefined
											: { enabled: request.enabled }),
										...(request.mode === undefined ? undefined : { mode: request.mode }),
										...(request.graph === undefined
											? undefined
											: {
													graphJson: request.graph,
													ruleIdsJson: flowRuleIds(request.graph),
													version,
												}),
										updatedAt: nowMs,
										updatedBy: userId,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(flowId)])
									.returning(),
							)
							if (row === undefined)
								return yield* new AlertFlowNotFoundError({
									message: "Alert flow not found",
									flowId,
								})
							if (request.graph !== undefined)
								yield* db.run(
									PG.insertInto(AlertFlowVersions).values({
										orgId,
										flowId,
										version,
										graphJson: request.graph,
										createdAt: nowMs,
										createdBy: userId,
									}),
								)
							if (request.enabled === false)
								yield* stopActiveRuns(db, orgId, flowId, nowMs, "the flow was disabled")
							const routed = row.enabled ? row.ruleIdsJson : []
							yield* releaseRules(
								db,
								orgId,
								flowId,
								Arr.filter(current.ruleIdsJson, (ruleId) => !Arr.contains(routed, ruleId)),
							)
							const lastRuns = yield* loadLastRuns(db, orgId, [row.id])
							return toDocument(row, names, lastRuns.get(row.id) ?? null)
						}),
					),
				)
			})

			const remove = Effect.fn("AlertFlowsService.delete")(function* (
				orgId: OrgId,
				permissions: Policy.Grants,
				flowId: AlertFlowId,
			) {
				yield* requireManage(permissions)
				const nowMs = yield* runtime.now
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// As create/update: two deletes sharing a rule must not each see the other still reading it.
							yield* lockOrgAlertRules(db, orgId)
							const current = yield* findRow(db, orgId, flowId)
							yield* stopActiveRuns(db, orgId, flowId, nowMs, "the flow was deleted")
							yield* releaseRules(db, orgId, flowId, current.ruleIdsJson)
							yield* db.run(
								PG.deleteFrom(AlertFlowVersions).where(($) => [
									$.orgId.eq(orgId),
									$.flowId.eq(flowId),
								]),
							)
							yield* db.run(
								PG.deleteFrom(AlertFlows).where(($) => [$.orgId.eq(orgId), $.id.eq(flowId)]),
							)
						}),
					),
				)
			})

			const stepsOf = (db: MapleDb, orgId: OrgId, runIds: ReadonlyArray<AlertFlowRunId>) =>
				Arr.isReadonlyArrayNonEmpty(runIds)
					? db.run(
							PG.from(AlertFlowRunSteps)
								.select()
								.where(($) => [$.orgId.eq(orgId), $.runId.in_(...runIds)]),
						)
					: Effect.succeed<ReadonlyArray<AlertFlowRunStepRow>>([])

			const listRuns = Effect.fn("AlertFlowsService.listRuns")(function* (
				orgId: OrgId,
				flowId: AlertFlowId,
				page: { readonly limit: number; readonly offset: number },
			) {
				return yield* dbExecute((db) =>
					Effect.gen(function* () {
						yield* findRow(db, orgId, flowId)
						const runs = yield* db.run(
							PG.from(AlertFlowRuns)
								.select()
								.where(($) => [$.orgId.eq(orgId), $.flowId.eq(flowId)])
								.orderBy(["startedAt", "desc"], ["id", "desc"])
								.limit(Num.ReducerMin.combine(page.limit, Num.increment(MAX_RUNS_PER_PAGE)))
								.offset(page.offset),
						)
						const steps = yield* stepsOf(
							db,
							orgId,
							Arr.map(runs, (run) => run.id),
						)
						return Arr.map(runs, (run) =>
							toRunDocument(
								run,
								Arr.filter(steps, (step) => step.runId === run.id),
							),
						)
					}),
				)
			})

			const findRun = (db: MapleDb, orgId: OrgId, runId: AlertFlowRunId) =>
				db
					.run(
						PG.from(AlertFlowRuns)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
							.limit(1),
					)
					.pipe(
						Effect.flatMap((rows) =>
							Arr.match(rows, {
								onEmpty: () =>
									Effect.fail(
										new AlertFlowRunNotFoundError({
											message: "Alert flow run not found",
											runId,
										}),
									),
								onNonEmpty: ([row]) => Effect.succeed(row),
							}),
						),
					)

			const getRun = Effect.fn("AlertFlowsService.getRun")(function* (
				orgId: OrgId,
				runId: AlertFlowRunId,
			) {
				return yield* dbExecute((db) =>
					Effect.gen(function* () {
						const run = yield* findRun(db, orgId, runId)
						const steps = yield* stepsOf(db, orgId, [runId])
						return toRunDocument(run, steps)
					}),
				)
			})

			const cancelRun = Effect.fn("AlertFlowsService.cancelRun")(function* (
				orgId: OrgId,
				permissions: Policy.Grants,
				runId: AlertFlowRunId,
			) {
				yield* requireManage(permissions)
				const nowMs = yield* runtime.now
				const hasAlerts = Option.isSome(alertsOption)
				// Step 1: fence out any in-flight tick (`attempt + 1`) and persist the durable interrupt
				// signal. When AlertsService is present, keep the run in its active status until incident
				// cleanup completes so `AlertFlowRunner.selectDue` durably recovers cleanup on crash.
				const fenced = yield* dbExecute((db) => {
					const fenceOnce = Effect.gen(function* () {
						const before = yield* findRun(db, orgId, runId)
						if (before.status !== "running" && before.status !== "incident_open") {
							return { done: true as const, alreadyTerminal: true as const }
						}
						return yield* db.transaction(
							Effect.gen(function* () {
								const rows = yield* db.run(
									PG.update(AlertFlowRuns)
										.set(
											hasAlerts
												? {
														nextWakeAt: nowMs,
														claimedAt: null,
														attempt: Num.increment(before.attempt),
														updatedAt: nowMs,
													}
												: {
														status: "cancelled" as const,
														endedAt: nowMs,
														nextWakeAt: null,
														claimedAt: null,
														attempt: Num.increment(before.attempt),
														updatedAt: nowMs,
													},
										)
										.where(($) => [
											$.orgId.eq(orgId),
											$.id.eq(runId),
											$.attempt.eq(before.attempt),
											$.status.in_("running", "incident_open"),
										])
										.returning("id"),
								)
								if (rows.length === 0) {
									return { done: false as const, alreadyTerminal: false as const }
								}
								yield* interruptFlowRun(db, {
									orgId,
									runId,
									reason: "the alert flow run was cancelled",
									resolveIncident: true,
									nowMs,
								})
								return { done: true as const, alreadyTerminal: false as const }
							}),
						)
					})
					return fenceOnce.pipe(
						Effect.repeat({ until: (res) => res.done, times: Num.decrement(CANCEL_TRIES) }),
					)
				})
				if (!fenced.done) {
					return yield* new AlertPersistenceError({
						message: "The run is being advanced right now; try cancelling it again.",
					})
				}

				// Step 2: resolve the run's incident + status pages while the run is still durably
				// selectable on crash (also runs for already-cancelled retries to finish status pages).
				if (Option.isSome(alertsOption)) {
					yield* alertsOption.value.flowResolveRun(
						orgId,
						runId,
						"Resolved: the alert flow run was cancelled",
					)
				}

				// Step 3: mark the run terminally cancelled now that incident cleanup has succeeded.
				return yield* dbExecute((db) => {
					const finalizeOnce = Effect.gen(function* () {
						const current = yield* findRun(db, orgId, runId)
						if (current.status !== "running" && current.status !== "incident_open") return true
						const rows = yield* db.run(
							PG.update(AlertFlowRuns)
								.set({
									status: "cancelled",
									endedAt: nowMs,
									nextWakeAt: null,
									claimedAt: null,
									// Only bump attempt a second time if a tick claimed the run during step 2.
									attempt:
										current.claimedAt === null
											? current.attempt
											: Num.increment(current.attempt),
									updatedAt: nowMs,
								})
								.where(($) => [
									$.orgId.eq(orgId),
									$.id.eq(runId),
									$.attempt.eq(current.attempt),
									$.status.in_("running", "incident_open"),
								])
								.returning("id"),
						)
						return rows.length > 0
					})
					return Effect.gen(function* () {
						if (hasAlerts && !fenced.alreadyTerminal) {
							yield* finalizeOnce.pipe(
								Effect.repeat({ until: (done) => done, times: Num.decrement(CANCEL_TRIES) }),
							)
						}
						const run = yield* findRun(db, orgId, runId)
						if (run.status === "running" || run.status === "incident_open") {
							return yield* new AlertPersistenceError({
								message: "The run is being advanced right now; try cancelling it again.",
							})
						}
						const steps = yield* stepsOf(db, orgId, [runId])
						return toRunDocument(run, steps)
					})
				})
			})

			return {
				list,
				get,
				validate,
				create,
				update,
				delete: remove,
				listRuns,
				getRun,
				cancelRun,
			} satisfies AlertFlowsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
