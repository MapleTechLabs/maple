import type { McpToolRegistrar } from "./types"
import { toMcpHttpError } from "../lib/map-http-error"
import { Effect, Option, Schema, Array as Arr } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { EscalationChainsService } from "@maple/backend-alerting/EscalationChainsService"
import {
	formatBreachWindow,
	formatEscalationChains,
	ruleConditionFields,
	ruleConfigWarnings,
	ruleNotFound,
	slowedNotice,
	toAlertRuleRow,
} from "../lib/alert-rules"
import * as P from "../lib/params"
import { dashboardPage } from "../lib/dashboard-page"
import { doc, type DocBlock } from "../lib/tool-doc"

/** How the rule treats an empty window, in words. */
const noDataLabel = (behavior: string): string => {
	switch (behavior) {
		case "skip":
			return "skip the check (never breaches)"
		case "zero":
			return "read as 0"
		case "alert":
			return "breach (alerts when the rule goes blind)"
		default:
			return behavior
	}
}

export function registerGetAlertRuleTool(server: McpToolRegistrar) {
	server.define({
		name: "get_alert_rule",
		title: "Get Alert Rule",
		description:
			"Get full configuration details of a specific alert rule including thresholds, service filters, evaluation settings, and notification destinations. Use list_alert_rules to find rule IDs.",
		parameters: Schema.Struct({
			rule_id: P.resourceId("alertRule", "Alert rule ID"),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading an alert rule"],
		handler: Effect.fn("McpTool.getAlertRule")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const alerts = yield* AlertRulesService

			const result = yield* alerts
				.listRules(tenant.orgId)
				.pipe(Effect.mapError(toMcpHttpError("get_alert_rule")))

			const rule = result.rules.find((r) => r.id === params.rule_id)
			if (!rule) return yield* ruleNotFound(params.rule_id)

			// Names only decorate the ids, so a failed destination read still returns the rule.
			const known = yield* (yield* AlertDestinationsService).listDestinations(tenant.orgId).pipe(
				Effect.map((r) => r.destinations),
				Effect.orElseSucceed(() => undefined),
			)
			const destinations = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(known), (known) =>
					Arr.map(rule.destinationIds, (id) => {
						const match = known.find((d) => d.id === id)
						return {
							id,
							name: match?.name ?? null,
							type: match?.type ?? null,
							enabled: match?.enabled ?? false,
						}
					}),
				),
			)

			const row = toAlertRuleRow(rule)
			// Chain names decorate the ids too; only a rule that uses a chain reads them.
			const escalationChains =
				row.escalationChains === undefined
					? undefined
					: yield* (yield* EscalationChainsService).list(tenant.orgId).pipe(
							Effect.map((r) =>
								Arr.map(row.escalationChains ?? [], (c) => ({
									...c,
									name: Option.getOrNull(
										Option.map(
											Arr.findFirst(r.chains, (chain) => chain.id === c.chainId),
											(chain) => chain.name,
										),
									),
								})),
							),
							Effect.orElseSucceed(() => row.escalationChains),
						)

			return {
				rule: {
					...row,
					...Option.match(Option.fromUndefinedOr(escalationChains), {
						onNone: () => undefined,
						onSome: (escalationChains) => ({ escalationChains }),
					}),
					excludeServiceNames: [...rule.excludeServiceNames],
					groupBy: rule.groupBy ? [...rule.groupBy] : null,
					minimumSampleCount: rule.minimumSampleCount,
					noDataBehavior: rule.noDataBehavior,
					consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
					consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
					renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
					apdexThresholdMs: rule.apdexThresholdMs,
					queryBuilderDraft: rule.queryBuilderDraft,
					rawQuerySql: rule.rawQuerySql,
					rawQueryReducer: rule.rawQueryReducer,
					thresholdUpper: rule.thresholdUpper,
					breachesOutOf: rule.breachesOutOf,
					...(rule.thresholds.length < 2
						? undefined
						: {
								thresholds: Arr.map(rule.thresholds, (tier) => ({
									severity: tier.severity,
									value: tier.value,
									recoveryValue: tier.recoveryValue,
								})),
							}),
					notificationTitle: rule.notificationTemplate?.title ?? null,
					notificationBody: rule.notificationTemplate?.body ?? null,
					lastEvaluationError: rule.lastEvaluationError,
					lastEvaluationErrorKind: rule.lastEvaluationErrorKind,
					slowedAt: rule.slowedAt,
					lastEvaluatedAt: rule.lastEvaluatedAt,
					...Option.match(Option.fromUndefinedOr(destinations), {
						onNone: () => undefined,
						onSome: (destinations) => ({ destinations }),
					}),
				},
			}
		}),
		render: ({ rule }) => {
			const blocks: Array<DocBlock> = [
				doc.fields([
					["ID", rule.id],
					["Status", rule.enabled ? "Enabled" : "Disabled"],
					[
						"Default rule",
						rule.isDefault === true
							? "yes: Maple keeps it enabled and unscoped; scope anomaly alerts with a new rule from create_alert_rule"
							: undefined,
					],
					["Severity", rule.severity],
					["Signal", rule.signalType],
					...ruleConditionFields(rule),
					// A two-tier rule lists each tier's recovery value in its own table below.
					[
						"Recovers past",
						rule.thresholds === undefined ? (rule.recoveryValue ?? undefined) : undefined,
					],
					[
						"Tags",
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(rule.tags), (tags) => Arr.join(tags, ", ")),
						),
					],
					["Slowed down at", rule.slowedAt ?? undefined],
					["Last evaluated", rule.lastEvaluatedAt ?? undefined],
					["Escalation", formatEscalationChains(rule.escalationChains)],
					["Last evaluation error", rule.lastEvaluationError ?? undefined],
					[
						"Last error kind",
						rule.lastEvaluationError == null
							? undefined
							: (rule.lastEvaluationErrorKind ?? undefined),
					],
				]),
				// An anomaly rule's scope is already its Scope row above.
				...(rule.signalType === "anomaly"
					? []
					: [
							doc.heading("Scope"),
							doc.fields([
								[
									"Service Names",
									rule.serviceNames.length > 0
										? Arr.join(rule.serviceNames, ", ")
										: "All services",
								],
								[
									"Exclude",
									rule.excludeServiceNames.length > 0
										? Arr.join(rule.excludeServiceNames, ", ")
										: undefined,
								],
								[
									"Environments",
									rule.environments.length > 0
										? Arr.join(rule.environments, ", ")
										: "All environments",
								],
								[
									"Group By",
									rule.groupBy && rule.groupBy.length > 0
										? Arr.join(rule.groupBy, ", ")
										: undefined,
								],
							]),
						]),
				doc.heading("Evaluation"),
				doc.fields([
					["Minimum Sample Count", rule.minimumSampleCount],
					["When No Data", noDataLabel(rule.noDataBehavior)],
					// N of M replaces "in a row" when the rule has a breach window.
					[
						rule.breachesOutOf == null ? "Consecutive Breaches Required" : "Breaches Required",
						formatBreachWindow(rule) ?? rule.consecutiveBreachesRequired,
					],
					["Consecutive Healthy Required", rule.consecutiveHealthyRequired],
					["Renotify Interval", `${rule.renotifyIntervalMinutes}m`],
				]),
			]

			if (rule.thresholds !== undefined) {
				blocks.push(
					doc.heading("Thresholds"),
					doc.table(
						["Severity", "Value", "Recovers past"],
						Arr.map(rule.thresholds, (tier) => [
							tier.severity,
							String(tier.value),
							tier.recoveryValue === null ? "-" : String(tier.recoveryValue),
						]),
					),
				)
			}

			if ((rule.apdexThresholdMs ?? 0) > 0) {
				blocks.push(
					doc.heading("Apdex Configuration"),
					doc.fields([["Apdex Threshold", `${rule.apdexThresholdMs}ms`]]),
				)
			}

			if (rule.signalType === "builder_query" && rule.queryBuilderDraft) {
				blocks.push(
					doc.heading("Query Builder"),
					doc.fields([
						["Data Source", rule.queryBuilderDraft.dataSource],
						["Aggregation", rule.queryBuilderDraft.aggregation],
						["Where", rule.queryBuilderDraft.whereClause || undefined],
					]),
				)
			}

			if (rule.signalType === "raw_query" && rule.rawQuerySql) {
				blocks.push(doc.heading("Raw SQL Query"), doc.code("sql", rule.rawQuerySql))
				if (rule.rawQueryReducer) blocks.push(doc.fields([["Reducer", rule.rawQueryReducer]]))
			}

			blocks.push(
				doc.heading("Notifications"),
				rule.destinationIds.length === 0
					? doc.text("No notification destinations configured.")
					: rule.destinations === undefined
						? doc.text(`Destination IDs: ${Arr.join(rule.destinationIds, ", ")}`)
						: doc.table(
								["Destination", "Type", "Enabled", "ID"],
								Arr.map(rule.destinations, (d) => [
									d.name ?? "(deleted destination)",
									d.type ?? "-",
									d.name === null ? "-" : d.enabled ? "Yes" : "No",
									d.id,
								]),
							),
			)

			if (rule.notificationTitle || rule.notificationBody) {
				blocks.push(doc.heading("Message Template"))
				if (rule.notificationTitle) blocks.push(doc.fields([["Title", rule.notificationTitle]]))
				if (rule.notificationBody) blocks.push(doc.text("Body:"), doc.code("", rule.notificationBody))
			}

			const warnings = [...ruleConfigWarnings(rule), ...slowedNotice(rule)]
			return {
				title: `Alert Rule: ${rule.name}`,
				page: dashboardPage(["alerts", "rules", rule.id]),
				...(warnings.length > 0 ? { notices: warnings } : undefined),
				blocks,
				next: [
					doc.next(
						"list_alert_checks",
						{ rule_id: rule.id },
						"recent evaluations: observed values and near-misses",
					),
					doc.next("get_incident_timeline", { rule_id: rule.id }, "incident history for this rule"),
					doc.next(
						"preview_alert_rule",
						{ rule_id: rule.id },
						"replay it over past data, with or without changes",
					),
				],
			}
		},
	})
}
