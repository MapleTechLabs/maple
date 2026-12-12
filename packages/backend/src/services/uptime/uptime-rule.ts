import { UptimeMonitorValidationError } from "@maple/domain/http"
import { makeManagedRuleWriter } from "../alerts/managed-rule-write"

/** Monitor edits and the scheduler's legacy backfill use the same name and destination checks. */
export const writeUptimeRule = makeManagedRuleWriter(
	(message) => new UptimeMonitorValidationError({ message }),
	(name) => `An alert rule or monitor named '${name}' already exists; pick another name`,
)
