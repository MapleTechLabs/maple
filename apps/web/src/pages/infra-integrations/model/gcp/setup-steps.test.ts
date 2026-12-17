import { describe, expect, it } from "vitest"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import { gcpSetupPlan } from "@maple/domain/gcp"
import { V2GcpConnector } from "@maple/domain/http/v2"

import { GCP_SETUP_FIXTURES } from "../../../../lab/gcp-setup-fixtures"

import { gcpAgentPrompt, gcpManualSteps, gcpRemovalList } from "./setup-steps"

const connector = (over: Record<string, unknown> = {}) =>
	Schema.decodeSync(V2GcpConnector)({
		id: "gcpc_YofPTrK9782DWwcnXhpcCw",
		object: "gcp_connector",
		scope_type: "project",
		scope_id: "acme-prod",
		project_id: "acme-prod",
		logs_enabled: true,
		metrics_enabled: true,
		security_enabled: false,
		created_at: "2026-10-17T12:00:00.000Z",
		last_log_received_at: null,
		last_log_error: null,
		applied_logs_enabled: null,
		applied_metrics_enabled: null,
		setup_reported_at: null,
		last_metrics_received_at: null,
		last_metrics_error: null,
		discovered_project_count: 0,
		last_resources_error: null,
		...over,
	})

const ORGANIZATION = {
	scope_type: "organization",
	scope_id: "123456789012",
	project_id: "acme-observability",
}

/** What the dialog renders from: the connector and the setup_scripts response. */
const plan = (of: V2GcpConnector) =>
	gcpSetupPlan({
		connectorId: of.id,
		scopeType: of.scope_type,
		scopeId: of.scope_id,
		projectId: of.project_id,
		pushEndpoint: GCP_SETUP_FIXTURES.project.push_endpoint,
		mapleServiceAccountEmail: GCP_SETUP_FIXTURES.project.maple_service_account_email,
		logsEnabled: of.logs_enabled,
		metricsEnabled: of.metrics_enabled,
		securityEnabled: of.security_enabled,
		logFilter: GCP_SETUP_FIXTURES.project.log_filter,
		securityPushEndpoint: SECURITY_PUSH,
	})

const SECURITY_PUSH =
	"https://api.maple.dev/api/integrations/gcp/security/018f2b3c-4d5e-6f70-8192-a3b4c5d6e7f8"

const titles = (of: V2GcpConnector) => Arr.map(gcpManualSteps(plan(of)), (step) => step.title)
const values = (of: V2GcpConnector, title: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(gcpManualSteps(plan(of)), (step) => step.title === title),
			(step) => Arr.map(step.fields, (field) => field.value),
		),
	)

describe("gcpManualSteps", () => {
	it("lists what the connection collects, Maple's grant before the read-only roles", () => {
		expect(titles(connector())).toEqual([
			"Enable the APIs",
			"Create the Pub/Sub topic",
			"Create the push service account",
			"Create the push subscription",
			"Create the Log Router sink",
			"Let the sink publish to the topic",
			"Send a test message",
			"Create the read-only service account",
			"Let Maple use the read-only account",
			"Grant the read-only roles",
		])
		expect(titles(connector({ metrics_enabled: false }))).not.toContain("Grant the read-only roles")
		expect(titles(connector({ logs_enabled: false }))).not.toContain("Create the Pub/Sub topic")
	})

	it("hands over the exact endpoint, filter and push account, and no Logs Writer grant", () => {
		const fixture = GCP_SETUP_FIXTURES.project
		expect(values(connector(), "Create the push subscription")).toEqual(
			expect.arrayContaining([
				fixture.push_endpoint,
				"maple-push-018f2b3c4d5e6f70819@acme-prod.iam.gserviceaccount.com",
			]),
		)
		expect(values(connector(), "Create the Log Router sink")).toContain(fixture.log_filter)
		expect(values(connector(), "Let the sink publish to the topic")).toEqual(["Pub/Sub Publisher"])
		// A published setup report confirms log forwarding through the signed push.
		expect(JSON.parse(String(values(connector(), "Send a test message")?.[0]))).toEqual({
			logName: "projects/acme-prod/logs/maple-setup",
			jsonPayload: { logs: true },
		})
	})

	it("routes an organization's sink to the topic by its full path", () => {
		const org = connector(ORGANIZATION)
		const sink = Option.getOrUndefined(
			Arr.findFirst(gcpManualSteps(plan(org)), (step) =>
				Str.startsWith("Create the Log Router sink")(step.title),
			),
		)
		expect(sink?.title).toBe("Create the Log Router sink on the organization")
		expect(
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(sink), (sink) =>
					Arr.map(sink.fields, (field) => field.value),
				),
			),
		).toEqual(
			expect.arrayContaining([
				"Other resource",
				"pubsub.googleapis.com/projects/acme-observability/topics/maple-018f2b3c4d5e6f708192a3b4",
			]),
		)
		expect(sink?.consoleUrl).toContain("organizationId=123456789012")
	})

	it("grants the quota role on the host project, the read roles on the scope", () => {
		const steps = gcpManualSteps(plan(connector(ORGANIZATION)))
		const scope = Option.getOrUndefined(
			Arr.findFirst(steps, (step) => step.title === "Grant the read-only roles on the organization"),
		)
		const host = Option.getOrUndefined(
			Arr.findFirst(
				steps,
				(step) => step.title === "Grant Service Usage Consumer on acme-observability",
			),
		)
		expect(scope?.consoleUrl).toContain("organizationId=123456789012")
		expect(
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(scope), (scope) =>
					Arr.map(scope.fields, (field) => field.value),
				),
			),
		).not.toContain("Service Usage Consumer")
		expect(host?.consoleUrl).toContain("project=acme-observability")
		expect(
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(host), (host) =>
					Arr.map(host.fields, (field) => field.value),
				),
			),
		).toContain("Service Usage Consumer")
	})

	it("sends findings through their own topic, signed by the push account, after the reader can read them", () => {
		const on = connector({ security_enabled: true })
		expect(Arr.drop(titles(on), 10)).toEqual([
			"Create the findings Pub/Sub topic",
			"Create the findings push subscription",
			"Send findings to the topic",
		])
		expect(values(on, "Create the findings push subscription")).toEqual(
			expect.arrayContaining([
				SECURITY_PUSH,
				"maple-push-018f2b3c4d5e6f70819@acme-prod.iam.gserviceaccount.com",
			]),
		)
		expect(values(on, "Grant the read-only roles")).toContain(
			"Monitoring Viewer, Cloud Asset Viewer, Security Center Findings Viewer, Service Usage Consumer",
		)
		expect(values(on, "Send findings to the topic")).toContain(
			"projects/acme-prod/topics/maple-018f2b3c4d5e6f708192a3b4-scc",
		)
	})

	it("sets up a findings-only connection with its own reader and push account", () => {
		const only = connector({ logs_enabled: false, metrics_enabled: false, security_enabled: true })
		expect(titles(only)).toEqual([
			"Enable the APIs",
			"Create the read-only service account",
			"Let Maple use the read-only account",
			"Grant the read-only roles",
			"Create the findings Pub/Sub topic",
			"Create the push service account",
			"Create the findings push subscription",
			"Send findings to the topic",
		])
		expect(values(only, "Create the read-only service account")).toContain(
			"Maple security findings reader",
		)
		expect(values(only, "Grant the read-only roles")).toContain(
			"Security Center Findings Viewer, Service Usage Consumer",
		)
	})

	it("opens a folder's console pages on the folder", () => {
		const steps = gcpManualSteps(plan(connector({ ...ORGANIZATION, scope_type: "folder" })))
		expect(
			Option.getOrUndefined(
				Arr.findFirst(steps, (step) => step.title === "Create the Log Router sink on the folder"),
			)?.consoleUrl,
		).toContain("folder=123456789012")
	})
})

describe("gcpRemovalList", () => {
	it("deletes the sink first and only what was set up and is now off", () => {
		const off = connector({
			...ORGANIZATION,
			logs_enabled: false,
			applied_logs_enabled: true,
			applied_metrics_enabled: true,
		})
		expect(Arr.map(gcpRemovalList(off), (item) => item.name)).toEqual([
			"maple-018f2b3c4d5e6f708192a3b4",
			"maple-018f2b3c4d5e6f708192a3b4",
			"maple-018f2b3c4d5e6f708192a3b4",
			"maple-push-018f2b3c4d5e6f70819@acme-observability.iam.gserviceaccount.com",
		])
		expect(gcpRemovalList(off)[0]?.what).toContain("then wait two minutes")
		expect(gcpRemovalList(connector({ logs_enabled: false, applied_logs_enabled: false }))).toEqual([])
		// Set up by hand or as code but never confirmed: listed, with nothing to confirm.
		const unconfirmed = gcpRemovalList(connector({ logs_enabled: false, applied_logs_enabled: null }))
		expect(Arr.map(unconfirmed, (item) => item.name)).toHaveLength(4)
		expect(Arr.some(unconfirmed, (item) => item.confirmed)).toBe(false)
		const reader = gcpRemovalList(connector({ metrics_enabled: false, applied_metrics_enabled: true }))
		expect(Arr.map(reader, (item) => item.name)).toEqual([
			"maple-018f2b3c4d5e6f708192a3b4@acme-prod.iam.gserviceaccount.com",
			"maple-018f2b3c4d5e6f708192a3b4@acme-prod.iam.gserviceaccount.com",
		])
		expect(reader[0]?.consoleUrl).toContain("iam-admin/iam?project=acme-prod")
	})

	it("keeps the reader while security findings still read through it", () => {
		expect(
			gcpRemovalList(
				connector({ metrics_enabled: false, applied_metrics_enabled: true, security_enabled: true }),
			),
		).toEqual([])
	})

	it("lists the findings export, subscription and topic for a disconnect with security findings", () => {
		const names = Arr.map(
			gcpRemovalList(connector({ security_enabled: true }), "all"),
			(item) => item.name,
		)
		expect(names).toEqual(
			expect.arrayContaining(["maple-018f2b3c4d5e6f708192a3b4", "maple-018f2b3c4d5e6f708192a3b4-scc"]),
		)
	})

	it("lists everything not known to be gone for a disconnect", () => {
		const loggingOnly = connector({
			logs_enabled: true,
			applied_logs_enabled: true,
			applied_metrics_enabled: false,
		})
		expect(gcpRemovalList(loggingOnly)).toEqual([])
		expect(Arr.map(gcpRemovalList(loggingOnly, "all"), (item) => item.name)).toHaveLength(4)
		expect(
			gcpRemovalList(connector({ applied_logs_enabled: false, applied_metrics_enabled: false }), "all"),
		).toEqual([])
	})
})

describe("gcpAgentPrompt", () => {
	it("asks for a plan before applying, verification with gcloud, and the file in full", () => {
		const config = GCP_SETUP_FIXTURES.project.terraform
		const prompt = gcpAgentPrompt({
			flavour: "terraform",
			config,
			plan: plan(connector()),
			connector: connector(),
		})
		expect(prompt).toContain("Run terraform plan and show me the plan. Apply only after I approve it.")
		expect(prompt).toContain(
			"gcloud pubsub subscriptions describe maple-018f2b3c4d5e6f708192a3b4 --project=acme-prod",
		)
		expect(prompt).toContain("Maple's first metrics read confirms read-only access")
		expect(Str.endsWith(`--- maple.tf ---\n${Str.trimEnd(config)}\n`)(prompt)).toBe(true)
	})

	it("says what it takes over and what applying a regenerated file removes", () => {
		const removing = connector({
			...ORGANIZATION,
			logs_enabled: false,
			applied_logs_enabled: true,
			applied_metrics_enabled: true,
		})
		const prompt = gcpAgentPrompt({
			flavour: "alchemy",
			config: "// stack",
			plan: plan(removing),
			connector: removing,
		})
		expect(prompt).toContain("deploys with --adopt to take them over")
		expect(prompt).toContain("Applying it removes what an earlier version of this file created")
		// What a script or the console made, no file removes: the prompt names it to delete by hand.
		expect(prompt).toContain("I delete by hand: Log Router sink on the organization")
		expect(prompt).toContain("keep that one and ask me")
		expect(prompt).toContain("to click I've removed them")
		expect(prompt).not.toContain("PROJECT_NUMBER")
	})
})
