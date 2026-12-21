import { describe, expect, it } from "vitest"
import { Array as Arr, Schema, String as Str, Option } from "effect"
import { gcpSetupPlan, type GcpSetupPlanInput } from "@maple/domain/gcp"
import { GcpConnectorId, GcpProjectId, GcpResourceNumber } from "@maple/primitives"
import { renderGcpAlchemy } from "./alchemy"
import { gcpLogFilter } from "./setup-scripts"
import { hcl, renderGcpTerraform } from "./terraform"

const connectorId = Schema.decodeSync(GcpConnectorId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")
const host = Schema.decodeSync(GcpProjectId)("acme-host")
const folder = Schema.decodeSync(GcpResourceNumber)("123456789012")
const NEW = { logs: false, reader: false }

const input: GcpSetupPlanInput = {
	connectorId,
	scopeType: "folder",
	scopeId: folder,
	projectId: host,
	pushEndpoint: `https://ingest.test/v1/logpush/gcp/${connectorId}`,
	mapleServiceAccountEmail: "collector@maple-prod.iam.gserviceaccount.com",
	logsEnabled: true,
	metricsEnabled: true,
	securityEnabled: false,
	logFilter: gcpLogFilter(["cloud_run"]),
	securityPushEndpoint: `https://api.test/api/integrations/gcp/security/${connectorId}`,
}
const org = Schema.decodeSync(GcpResourceNumber)("987654321098")

const plan = (overrides: Partial<GcpSetupPlanInput> = {}) => gcpSetupPlan({ ...input, ...overrides })

/** A value as HCL or TypeScript reads a string literal without templates: JSON's escapes. */
const literal = (rendered: string | null, pattern: string) => {
	const value = new RegExp(pattern, "m").exec(rendered ?? "")?.[1]
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(value), (value) => JSON.parse(value) as unknown),
	)
}

it("renderGcpTerraform", () => {
	{
		// sets the connection's values once, as locals HCL reads back unchanged
		const rendered = renderGcpTerraform(plan(), NEW)
		const local = (name: string) => literal(rendered, `^ {2}${name} += (".*")$`)
		expect.soft(local("project_id")).toBe("acme-host")
		expect.soft(local("folder_id")).toBe("123456789012")
		expect.soft(local("push_endpoint")).toBe(input.pushEndpoint)
		expect.soft(local("log_filter")).toBe(input.logFilter)
		expect.soft(local("maple_service_account")).toBe(input.mapleServiceAccountEmail)
		expect.soft(rendered).not.toMatch(/maple_gcp_|secret=/)
	}

	// escapes what HCL would read as a template
	expect.soft(hcl('a"${b}%{c}\\d')).toBe('"a\\"$${b}%%{c}\\\\d"')

	{
		// places the sink and the read-only grants on the scope, and leaves the shared Logs Writer grant alone
		const rendered = renderGcpTerraform(plan(), NEW)
		expect.soft(rendered).toContain('resource "google_logging_folder_sink" "maple"')
		// Every sink on the scope writes as the same identity: a destroy must not revoke its grant.
		expect.soft(rendered).not.toMatch(/role += "roles\/logging\.logWriter"/)
		expect
			.soft(renderGcpTerraform(plan({ scopeType: "project", scopeId: host }), NEW))
			.toContain('resource "google_logging_project_sink" "maple"')
	}
	{
		// imports what a setup script created instead of creating it again
		const rendered = renderGcpTerraform(plan(), { logs: true, reader: true })
		expect
			.soft(rendered)
			.toMatch(
				/to = google_logging_folder_sink\.maple\s+id = "folders\/123456789012\/sinks\/maple-018f2b3c4d5e4f708192a3b4"/,
			)
		expect
			.soft(rendered)
			.toMatch(
				/to = google_service_account\.maple_reader\s+id = "projects\/acme-host\/serviceAccounts\/maple-018f2b3c4d5e4f708192a3b4@acme-host\.iam\.gserviceaccount\.com"/,
			)
		// Only commented: a resource only some earlier setups created is taken over by uncommenting.
		expect.soft(renderGcpTerraform(plan(), NEW)).not.toMatch(/^import \{/m)
	}
})

describe("renderGcpTerraform with security findings", () => {
	const secure = (overrides: Partial<GcpSetupPlanInput> = {}) =>
		plan({ securityEnabled: true, ...overrides })
	const scopes = [
		["project", host, "project      = local.project_id", "projects/acme-host"],
		["folder", folder, "folder       = local.folder_id", "folders/123456789012"],
		["organization", org, "organization = local.organization_id", "organizations/987654321098"],
	] as const

	it("configures notifications at each finding scope", () => {
		for (const [scopeType, scopeId, scopeLine, parent] of scopes) {
			const rendered = renderGcpTerraform(secure({ scopeType, scopeId }), NEW)
			expect
				.soft(rendered, String(scopeType))
				.toContain(`resource "google_scc_v2_${scopeType}_notification_config" "maple" {`)
			expect.soft(rendered, String(scopeType)).toContain(`  ${scopeLine}\n`)
			expect.soft(rendered, String(scopeType)).toMatch(/location +=  ?"global"/)
			expect
				.soft(rendered, String(scopeType))
				.toContain("pubsub_topic = google_pubsub_topic.maple_security.id")
			expect
				.soft(rendered, String(scopeType))
				.toContain(
					`#   id = "${parent}/locations/global/notificationConfigs/maple-018f2b3c4d5e4f708192a3b4"`,
				)
			// The findings role on the scope, for the same reader the metrics roles go to.
			expect.soft(rendered, String(scopeType)).toContain('"roles/securitycenter.findingsViewer",')
		}
	})

	it("signs the findings pushes for the API's address, with no secret", () => {
		const rendered = renderGcpTerraform(secure(), NEW)
		const local = (name: string) => literal(rendered, `^ {2}${name} += (".*")$`)
		expect(local("security_push_endpoint")).toBe(input.securityPushEndpoint)
		expect(local("security_filter")).toBe('state="ACTIVE" OR state="INACTIVE"')
		expect(rendered).toMatch(
			/resource "google_pubsub_subscription" "maple_security" \{[\s\S]*?push_endpoint = local\.security_push_endpoint[\s\S]*?no_wrapper \{\s*write_metadata = false[\s\S]*?service_account_email = google_service_account\.maple_push\.email\s*audience += local\.security_push_endpoint/,
		)
		expect(rendered).toContain("#   Security findings:     on")
		// The notification configs need a provider that has all three.
		expect(rendered).toContain('version = ">= 5.42, < 8.0"')
		expect(rendered).not.toMatch(/maple_gcp_|secret=/)
	})
})

describe("renderGcpAlchemy", () => {
	const project = (overrides: Partial<GcpSetupPlanInput> = {}) =>
		plan({ scopeType: "project", scopeId: host, ...overrides })

	it("sets the connection's values once, as constants TypeScript reads back unchanged", () => {
		const rendered = renderGcpAlchemy(project(), NEW)
		const constant = (name: string) => literal(rendered, `^const ${name} = (".*")$`)
		expect.soft(constant("PUSH_ENDPOINT")).toBe(input.pushEndpoint)
		expect.soft(constant("LOG_FILTER")).toBe(input.logFilter)
		expect.soft(constant("MAPLE_SERVICE_ACCOUNT")).toBe(input.mapleServiceAccountEmail)
		// Google names the Pub/Sub service agent by the project's number, which only the customer has.
		expect.soft(constant("PROJECT_NUMBER")).toBe("")
		expect.soft(rendered).not.toMatch(/maple_gcp_|secret=|logging\.logWriter",/)

		// alchemy's IAM members stop at projects: the file brings its own grant for a folder's policy.
		// grants the read roles on a folder through its own resource, the quota role on the host
		const folder = renderGcpAlchemy(plan(), NEW)
		expect.soft(literal(folder, '^const SCOPE = (".*")$')).toBe("folders/123456789012")
		expect.soft(folder).toContain("yield* ScopeIamMember(")
		expect.soft(folder).toMatch(/"maple-reader-serviceusage\.serviceUsageConsumer", \{\s*kind: "project"/)
		expect
			.soft(renderGcpAlchemy(plan({ metricsEnabled: false }), NEW))
			.toContain('folderId: "123456789012"')
		expect.soft(renderGcpAlchemy(project(), NEW)).not.toContain("ScopeIamMember")
	})

	it("configures v2 notifications at each finding scope", () => {
		for (const [scopeType, scopeId, parent] of [
			["project", host, "projects/acme-host"],
			["folder", folder, "folders/123456789012"],
			["organization", org, "organizations/987654321098"],
		] as const) {
			const rendered = renderGcpAlchemy(plan({ scopeType, scopeId, securityEnabled: true }), NEW)
			const constant = (name: string) => literal(rendered, `^const ${name} = (".*")$`)
			expect.soft(constant("SCOPE"), String(scopeType)).toBe(parent)
			expect
				.soft(constant("SECURITY_PUSH_ENDPOINT"), String(scopeType))
				.toBe(input.securityPushEndpoint)
			expect
				.soft(constant("SECURITY_FILTER"), String(scopeType))
				.toBe('state="ACTIVE" OR state="INACTIVE"')
			expect
				.soft(rendered, String(scopeType))
				.toMatch(
					/yield\* SccNotification\("maple-security-notification", \{\s*parent: SCOPE,\s*configId: "maple-018f2b3c4d5e4f708192a3b4",\s*pubsubTopic: securityTopic\.name,/,
				)
			// The v2 API: alchemy's own SecurityCenter resources call v1, whose findings name no location.
			expect.soft(rendered, String(scopeType)).toContain('"https://securitycenter.googleapis.com/v2"')
			expect.soft(rendered, String(scopeType)).toContain("/locations/global/notificationConfigs")
			// User OAuth tokens from gcloud need a quota project header for securitycenter.googleapis.com.
			expect.soft(rendered, String(scopeType)).toContain('"x-goog-user-project": env.project')
			expect.soft(rendered, String(scopeType)).toContain("SccNotificationProvider.pipe(")
			expect.soft(rendered, String(scopeType)).toContain('"roles/securitycenter.findingsViewer"')
		}
	})

	it("signs the findings pushes as the one push identity, for the API's address", () => {
		const both = renderGcpAlchemy(project({ securityEnabled: true }), NEW)
		expect
			.soft(
				Arr.filter(Str.split("\n")(both), (line) =>
					Str.includes('GCP.IAM.ServiceAccount("maple-push"')(line),
				),
			)
			.toHaveLength(1)
		expect
			.soft(both)
			.toMatch(
				/const securityPushConfig = \{\s*pushEndpoint: SECURITY_PUSH_ENDPOINT,\s*noWrapper: \{ writeMetadata: false \},\s*oidcToken: \{ serviceAccountEmail: pushAccount\.email, audience: SECURITY_PUSH_ENDPOINT \},/,
			)
		const findingsOnly = renderGcpAlchemy(
			project({ securityEnabled: true, logsEnabled: false, metricsEnabled: false }),
			NEW,
		)
		expect.soft(literal(findingsOnly, '^const PROJECT_NUMBER = (".*")$')).toBe("")
		expect.soft(findingsOnly).not.toMatch(/LOG_FILTER|GCP\.Logging|maple-topic/)
		expect.soft(findingsOnly).not.toContain("roles/monitoring.viewer")
		expect.soft(findingsOnly).toContain("//   Security findings:     on")
		expect.soft(findingsOnly).not.toMatch(/maple_gcp_|secret=/)

		// adopts what a setup script created
		expect
			.soft(renderGcpAlchemy(project(), { logs: true, reader: false }))
			.toContain("--stage maple --adopt")
		expect.soft(renderGcpAlchemy(project(), NEW)).not.toContain("--stage maple --adopt")
	})
})
