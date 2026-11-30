import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { toMcpHttpError } from "../lib/map-http-error"
import { Effect, Schema } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertRulesService } from "@maple/backend/services/alerts/AlertRulesService"
import { defaultAnomalyRuleRefused, parseRuleId, ruleNotFoundFromError } from "../lib/alert-rules"
import { DEFAULT_ANOMALY_RULE_PROTECTED_MESSAGE } from "@maple/backend/services/alerts/anomaly/anomaly-rule"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

export function registerDeleteAlertRuleTool(server: McpToolRegistrar) {
	server.define({
		name: "delete_alert_rule",
		title: "Delete Alert Rule",
		description:
			"Permanently delete an alert rule together with its incident history, delivery events and evaluation state. " +
			"Irreversible; requires confirm=true. Ids from list_alert_rules.",
		parameters: Schema.Struct({
			rule_id: P.resourceId("alertRule", "Alert rule ID"),
			confirm: P.flag("Must be true. There is no undo."),
		}),
		hints: { readOnly: false, destructive: true, idempotent: false },
		permission: "alerts:manage",
		phrases: ["Deleting an alert rule"],
		handler: Effect.fn("McpTool.deleteAlertRule")(function* (params) {
			if (params.confirm !== true) {
				return yield* new McpInvalidInputError({
					message: `Deletion not confirmed. Re-call delete_alert_rule with confirm=true to permanently delete rule ${params.rule_id} and its incident history.`,
					parameter: "confirm",
				})
			}

			const ruleId = yield* parseRuleId(params.rule_id)
			const tenant = yield* CurrentMcpTenant
			const alerts = yield* AlertRulesService

			const result = yield* alerts.deleteRule(tenant.orgId, tenant.permissions, ruleId).pipe(
				Effect.catchTags({
					"@maple/http/errors/AlertRuleNotFoundError": ruleNotFoundFromError,
					"@maple/http/errors/AlertValidationError": (error) =>
						Effect.fail(
							error.message === DEFAULT_ANOMALY_RULE_PROTECTED_MESSAGE
								? defaultAnomalyRuleRefused({ id: ruleId }, "delete")
								: new McpInvalidInputError({ message: error.message }),
						),
					"@maple/http/errors/AlertForbiddenError": (error) =>
						Effect.fail(toMcpHttpError("delete_alert_rule")(error)),
					"@maple/http/errors/AlertPersistenceError": (error) =>
						Effect.fail(toMcpHttpError("delete_alert_rule")(error)),
				}),
			)

			return { id: result.id }
		}),
		render: (output) => ({
			title: "Alert Rule Deleted",
			blocks: [doc.fields([["ID", output.id]])],
			next: [doc.next("list_alert_rules", {}, "the remaining rules")],
		}),
	})
}
