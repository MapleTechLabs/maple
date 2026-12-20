import { AlertDestinationId } from "@maple/domain/http"

import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { anomalyScopeSummary, isDefaultAnomalyRule } from "./anomaly-rule"
import { buildRuleCreateParamsV2, defaultRuleForm } from "./form-utils"
import { switchSignalKind } from "./rule-modes"

const anomalyForm = (overrides: Partial<ReturnType<typeof defaultRuleForm>> = {}) =>
	switchSignalKind({ ...defaultRuleForm(), name: "Checkout anomalies", ...overrides }, "anomaly").form

it("anomaly rules", () => {
	// only an unscoped anomaly rule is the default one
	expect.soft(isDefaultAnomalyRule(anomalyForm())).toBe(true)
	expect.soft(isDefaultAnomalyRule(anomalyForm({ serviceNames: ["checkout"] }))).toBe(false)
	expect.soft(isDefaultAnomalyRule({ ...anomalyForm(), anomalySignals: ["throughput"] })).toBe(false)
	expect.soft(isDefaultAnomalyRule(defaultRuleForm())).toBe(false)

	// saves both tiers at the severity codes and sends its signals and scope
	const form = {
		...anomalyForm({ serviceNames: ["checkout"], environments: ["production"] }),
		anomalySignals: ["error_spike" as const],
	}
	const params = buildRuleCreateParamsV2(form)
	expect.soft(params.signal_type).toBe("anomaly")
	expect.soft(params.anomaly_signals).toEqual(["error_spike"])
	expect.soft(params.service_names).toEqual(["checkout"])
	expect.soft(params.environments).toEqual(["production"])
	expect.soft(Arr.map(params.thresholds ?? [], (tier) => [tier.severity, tier.value])).toEqual([
		["warning", 1],
		["critical", 2],
	])

	// leaving the anomaly kind starts a query from error rate with both tiers' destinations
	const warning = AlertDestinationId.make("00000000-0000-4000-8000-0000000000a1")
	const critical = AlertDestinationId.make("00000000-0000-4000-8000-0000000000b2")
	const scoped = anomalyForm({ serviceNames: ["checkout"], destinationIds: [warning] })
	const anomaly = {
		...scoped,
		escalation: scoped.escalation === null ? null : { ...scoped.escalation, destinationIds: [critical] },
	}
	const left = switchSignalKind(anomaly, "builtin").form
	expect.soft(left.signalType).toBe("error_rate")
	expect.soft(left.escalation).toBeNull()
	expect.soft(left.destinationIds).toEqual([warning, critical])
	expect.soft(left.serviceNames).toEqual(["checkout"])
	expect.soft(left.threshold).toBe(defaultRuleForm().threshold)

	// summarises the scope, counting long lists
	expect
		.soft(
			anomalyScopeSummary({
				serviceNames: ["a", "b", "c"],
				environments: [],
				anomalySignals: ["log_volume"],
			}),
		)
		.toBe("3 services · all environments · Log volume")
})
