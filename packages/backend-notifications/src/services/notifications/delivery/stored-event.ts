/** A queued delivery's CloudEvents envelope, made again for a later event about the same incident. */
import { projectAlertLifecycleEvent, type AlertLifecycleEventInput } from "@maple/alerting-core"
import { AlertComparator, type OrgId } from "@maple/domain/http"
import { Option, Result, Schema } from "effect"
import type { StoredDeliveryPayload } from "./stored-payload"

const decodeComparator = Schema.decodeUnknownOption(AlertComparator)

/** The envelope for `change`, with the rule and incident `payload` names; none when it names no rule. */
export const storedLifecycleEvent = (
	orgId: OrgId,
	payload: StoredDeliveryPayload,
	change: Pick<
		AlertLifecycleEventInput,
		"eventType" | "incidentStatus" | "value" | "sampleCount" | "occurredAtMs"
	>,
) =>
	Option.gen(function* () {
		const rule = yield* Option.fromNullishOr(payload.rule)
		const ruleId = yield* Option.fromNullishOr(rule.id)
		const comparator = yield* decodeComparator(rule.comparator)
		return yield* Result.getSuccess(
			projectAlertLifecycleEvent({
				tenantId: orgId,
				ruleId,
				ruleName: rule.name ?? "Alert",
				incidentId: payload.incidentId ?? null,
				groupKey: rule.groupKey ?? null,
				signalType: rule.signalType ?? "throughput",
				severity: rule.severity ?? "warning",
				comparator,
				threshold: rule.threshold ?? 0,
				thresholdUpper: rule.thresholdUpper ?? null,
				windowMinutes: rule.windowMinutes ?? 5,
				...change,
			}),
		)
	})
