import { HttpApiBuilder } from "effect/http-api"
import {
	AlertFlowPatchRequest,
	AlertFlowUpsertRequest,
	CurrentTenant,
	type AlertFlowBacktestResult,
	type AlertFlowDocument,
	type AlertFlowRunDocument,
} from "@maple/domain/http"
import type {
	V2AlertFlow,
	V2AlertFlowBacktest,
	V2AlertFlowDeleteResponse,
	V2AlertFlowRun,
} from "@maple/domain/http/v2"
import { MapleApiV2, paginateArray, paginateOffsetQuery, timestamp } from "@maple/domain/http/v2"
import { Array as Arr, Effect } from "effect"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { AlertFlowsService } from "@maple/backend/services/alerts/AlertFlowsService"
import { AlertFlowBacktestService } from "@maple/backend/services/alerts/AlertFlowBacktestService"

export const toV2AlertFlow = (doc: AlertFlowDocument): V2AlertFlow => ({
	id: doc.id,
	object: "alert_flow",
	name: doc.name,
	description: doc.description,
	enabled: doc.enabled,
	mode: doc.mode,
	version: doc.version,
	graph: doc.graph,
	rule_ids: doc.ruleIds,
	summary: doc.summary,
	warnings: doc.warnings,
	created_at: timestamp(doc.createdAt),
	updated_at: timestamp(doc.updatedAt),
	last_run:
		doc.lastRun === null
			? null
			: {
					id: doc.lastRun.id,
					status: doc.lastRun.status,
					started_at: timestamp(doc.lastRun.startedAt),
				},
})

export const toV2AlertFlowRun = (doc: AlertFlowRunDocument): V2AlertFlowRun => ({
	id: doc.id,
	object: "alert_flow_run",
	flow_id: doc.flowId,
	version: doc.version,
	mode: doc.mode,
	status: doc.status,
	group_key: doc.groupKey,
	trigger_rule_id: doc.triggerRuleId,
	trigger_node_id: doc.triggerNodeId,
	incident_id: doc.incidentId,
	investigation_id: doc.investigationId,
	waiting: Arr.map(doc.waiting, (w) => ({ node_id: w.nodeId, wake_at: timestamp(w.wakeAt) })),
	context: doc.context,
	steps: Arr.map(doc.steps, (step) => ({
		node_id: step.nodeId,
		port: step.port,
		outcome: step.outcome,
		detail: step.detail,
		output: step.output,
		started_at: timestamp(step.startedAt),
		ended_at: step.endedAt === null ? null : timestamp(step.endedAt),
	})),
	started_at: timestamp(doc.startedAt),
	ended_at: doc.endedAt === null ? null : timestamp(doc.endedAt),
})

export const toV2AlertFlowBacktest = (result: AlertFlowBacktestResult): V2AlertFlowBacktest => ({
	object: "alert_flow_backtest",
	days: result.days,
	runs: result.runs,
	incidents_opened: result.incidentsOpened,
	rule_incidents: result.ruleIncidents,
	nodes: Arr.map(result.nodes, (node) => ({ node_id: node.nodeId, reached: node.reached })),
	edges: result.edges,
	stopped: Arr.map(result.stopped, (stop) => ({
		node_id: stop.nodeId,
		port: stop.port,
		count: stop.count,
	})),
	notes: result.notes,
})

export const HttpV2AlertFlowsLive = HttpApiBuilder.group(MapleApiV2, "alertFlows", (handlers) =>
	Effect.gen(function* () {
		const flows = yield* AlertFlowsService
		const backtests = yield* AlertFlowBacktestService

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					// The service returns the org's whole (capped) set, so pages are cut from it.
					const all = yield* flows.list(tenant.orgId)
					const page = yield* paginateArray(Arr.map(all, toV2AlertFlow), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const flow = yield* flows.get(tenant.orgId, params.id)
					return toV2AlertFlow(flow)
				}),
			)
			.handle("validate", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const result = yield* flows.validate(tenant.orgId, payload.graph)
					return {
						object: "alert_flow_validation" as const,
						valid: result.valid,
						issues: result.issues,
						warnings: result.warnings,
						summary: result.summary,
					}
				}),
			)
			.handle("backtest", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const result = yield* backtests.backtest(tenant.orgId, payload.graph, payload.days)
					return toV2AlertFlowBacktest(result)
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const created = yield* flows.create(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						new AlertFlowUpsertRequest({
							name: payload.name,
							graph: payload.graph,
							...(payload.description === undefined
								? undefined
								: { description: payload.description }),
							...(payload.enabled === undefined ? undefined : { enabled: payload.enabled }),
							...(payload.mode === undefined ? undefined : { mode: payload.mode }),
						}),
					)
					yield* recordHttpAudit("alert_flow.created", {
						resourceId: created.id,
						metadata: {
							name: created.name,
							nodes: created.graph.nodes.length,
							mode: created.mode,
						},
					})
					return toV2AlertFlow(created)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const updated = yield* flows.update(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						params.id,
						new AlertFlowPatchRequest({
							...(payload.name === undefined ? undefined : { name: payload.name }),
							...(payload.description === undefined
								? undefined
								: { description: payload.description }),
							...(payload.enabled === undefined ? undefined : { enabled: payload.enabled }),
							...(payload.mode === undefined ? undefined : { mode: payload.mode }),
							...(payload.graph === undefined ? undefined : { graph: payload.graph }),
						}),
					)
					yield* recordHttpAudit("alert_flow.updated", {
						resourceId: updated.id,
						metadata: {
							name: updated.name,
							version: updated.version,
							mode: updated.mode,
							enabled: updated.enabled,
						},
					})
					return toV2AlertFlow(updated)
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* flows.delete(tenant.orgId, tenant.permissions, params.id)
					yield* recordHttpAudit("alert_flow.deleted", { resourceId: params.id })
					const deleted: V2AlertFlowDeleteResponse = {
						id: params.id,
						object: "alert_flow",
						deleted: true,
					}
					return deleted
				}),
			)
			.handle("listRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const page = yield* paginateOffsetQuery(query, (window) =>
						flows.listRuns(tenant.orgId, params.id, window),
					)
					return { object: "list" as const, ...page, data: Arr.map(page.data, toV2AlertFlowRun) }
				}),
			)
	}),
)

export const HttpV2AlertFlowRunsLive = HttpApiBuilder.group(MapleApiV2, "alertFlowRuns", (handlers) =>
	Effect.gen(function* () {
		const flows = yield* AlertFlowsService

		return handlers
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const run = yield* flows.getRun(tenant.orgId, params.id)
					return toV2AlertFlowRun(run)
				}),
			)
			.handle("cancel", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const run = yield* flows.cancelRun(tenant.orgId, tenant.permissions, params.id)
					yield* recordHttpAudit("alert_flow_run.cancelled", { resourceId: params.id })
					return toV2AlertFlowRun(run)
				}),
			)
	}),
)
