import { Layer } from "effect"
import { DetectedIssueWriter } from "@maple/backend-integrations/planetscale/detected-issue-port"
import { ensureAgentActorRow } from "./agent-actor-row"
import { insertDetectedIssue, insertDetectorEvent, refreshDetectedIssue } from "./detected-issue"
import { applyIssueReopen } from "./issue-reopen"

export const detectedIssueWriter = {
	ensureAgentActorRow,
	insertDetectedIssue,
	refreshDetectedIssue,
	insertDetectorEvent,
	applyIssueReopen,
}

export const DetectedIssueWriterLive = Layer.succeed(DetectedIssueWriter, detectedIssueWriter)
