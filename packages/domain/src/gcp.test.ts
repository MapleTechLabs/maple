import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { gcpSetupPlan, type GcpSetupPlanInput } from "./gcp"
import { GcpConnectorId, GcpProjectId, GcpResourceNumber } from "@maple/primitives"

const connectorId = Schema.decodeSync(GcpConnectorId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")

describe("gcpSetupPlan", () => {
	const project = Schema.decodeSync(GcpProjectId)("acme-prod")
	const input: GcpSetupPlanInput = {
		connectorId,
		scopeType: "project",
		scopeId: project,
		projectId: project,
		pushEndpoint: `https://ingest.test/v1/logpush/gcp/${connectorId}`,
		mapleServiceAccountEmail: "collector@maple-prod.iam.gserviceaccount.com",
		logsEnabled: true,
		metricsEnabled: true,
		securityEnabled: false,
		logFilter: 'NOT log_id("cloudaudit.googleapis.com/data_access")',
		securityPushEndpoint: `https://api.test/api/integrations/gcp/security/${connectorId}`,
	}

	it("sends findings through their own topic, at the scope's Security Command Center parent", () => {
		const number = Schema.decodeSync(GcpResourceNumber)("123456789012")
		const parents = [
			["project", project, "projects/acme-prod"],
			["folder", number, "folders/123456789012"],
			["organization", number, "organizations/123456789012"],
		] as const
		for (const [scopeType, scopeId, parent] of parents) {
			const security = gcpSetupPlan({ ...input, scopeType, scopeId, securityEnabled: true }).security
			expect.soft(security).toEqual({
				parent,
				notificationConfig: "maple-018f2b3c4d5e4f708192a3b4",
				topic: "maple-018f2b3c4d5e4f708192a3b4-scc",
				subscription: "maple-018f2b3c4d5e4f708192a3b4-scc",
				filter: 'state="ACTIVE" OR state="INACTIVE"',
				pushEndpoint: input.securityPushEndpoint,
				pushServiceAccountId: "maple-push-018f2b3c4d5e4f70819",
				// The same account log pushes sign as: the API checks it the way the gateway does.
				pushServiceAccountEmail: gcpSetupPlan(input).logs?.pushServiceAccountEmail,
			})
		}
		// The topic differs from the log topic: a finding must never reach the log receiver.
		const both = gcpSetupPlan({ ...input, securityEnabled: true })
		expect.soft(both.security?.topic).not.toBe(both.logs?.topic)

		// gives the reader the findings role with security, and the metrics roles only with metrics
		const roles = (metricsEnabled: boolean, securityEnabled: boolean) =>
			gcpSetupPlan({ ...input, metricsEnabled, securityEnabled }).reader?.scopeRoles ?? null
		expect.soft(roles(true, false)).toEqual(["roles/monitoring.viewer", "roles/cloudasset.viewer"])
		expect.soft(roles(false, true)).toEqual(["roles/securitycenter.findingsViewer"])
		expect
			.soft(roles(true, true))
			.toEqual([
				"roles/monitoring.viewer",
				"roles/cloudasset.viewer",
				"roles/securitycenter.findingsViewer",
			])
		expect.soft(roles(false, false)).toBeNull()

		// switches on Security Command Center's APIs for findings, and the metrics APIs only for metrics
		const findingsOnly = gcpSetupPlan({
			...input,
			logsEnabled: false,
			metricsEnabled: false,
			securityEnabled: true,
		})
		expect
			.soft(findingsOnly.apis)
			.toEqual([
				"cloudresourcemanager.googleapis.com",
				"iam.googleapis.com",
				"iamcredentials.googleapis.com",
				"pubsub.googleapis.com",
				"securitycenter.googleapis.com",
			])
		expect.soft(findingsOnly.logs).toBeNull()
		expect.soft(gcpSetupPlan(input).apis).not.toContain("securitycenter.googleapis.com")
	})
})
