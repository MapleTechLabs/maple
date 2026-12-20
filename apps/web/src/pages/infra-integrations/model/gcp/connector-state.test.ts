import { describe, expect, it } from "vitest"

import { DateTime, Option } from "effect"

import {
	gcpCollectLock,
	gcpConnectionState,
	gcpCreateRequest,
	gcpDraftEffect,
	gcpMetricsState,
	gcpOverlapNote,
	gcpPendingChanges,
	gcpRunAsked,
	gcpScopeRoles,
	gcpScriptNeeded,
	gcpSetupRunning,
	type GcpConnectorDraft,
} from "./connector-state"

const NOW = Date.parse("2026-10-08T12:00:00.000Z")
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000))

/** A project connection whose script ran an hour ago and that delivers both. */
const connector = (over: Partial<Parameters<typeof gcpDraftEffect>[0]> = {}) => ({
	scope_type: "project" as const,
	logs_enabled: true,
	metrics_enabled: true,
	security_enabled: false,
	applied_logs_enabled: true as boolean | null,
	applied_metrics_enabled: true as boolean | null,
	setup_reported_at: ago(60) as string | null,
	last_log_received_at: ago(1) as string | null,
	last_log_error: null as string | null,
	last_metrics_received_at: ago(4) as string | null,
	last_metrics_error: null as string | null,
	discovered_project_count: 1,
	last_resources_error: null as string | null,
	created_at: ago(120),
	...over,
})
/** As created: nothing reported, nothing arrived. */
const fresh = { applied_logs_enabled: null, applied_metrics_enabled: null, setup_reported_at: null }
const NEVER = { last_log_received_at: null, last_metrics_received_at: null }

describe("gcpMetricsState", () => {
	const metrics = (over: Parameters<typeof connector>[0]) => gcpMetricsState(connector(over), NOW)
	const SIGN_IN = "Maple can't sign in as this connection's read-only service account yet."

	it("is failing once the grace is over and nothing was read in the last two polls", () => {
		expect(metrics({ ...NEVER, setup_reported_at: ago(11), last_metrics_error: SIGN_IN })).toEqual({
			kind: "failing",
			error: SIGN_IN,
			lastMetricsReceivedAt: null,
		})
		expect(metrics({ last_metrics_received_at: ago(11), last_metrics_error: "denied" })).toEqual({
			kind: "failing",
			error: "denied",
			lastMetricsReceivedAt: ago(11),
		})
	})
})

describe("gcpConnectionState", () => {
	const state = (over: Parameters<typeof connector>[0]) => gcpConnectionState(connector(over), NOW)

	it("waits between the sections of a first run, and is setup pending if the second never reports", () => {
		const midRun = { applied_metrics_enabled: null, setup_reported_at: ago(0), ...NEVER }
		expect(state(midRun)).toBe("waiting")
		expect(gcpSetupRunning(connector(midRun), NOW)).toBe(true)
		expect(gcpScriptNeeded(connector(midRun), NOW)).toBeNull()
		expect(gcpPendingChanges(connector(midRun), NOW)).toEqual([])

		const stopped = { ...midRun, setup_reported_at: ago(3) }
		expect(state(stopped)).toBe("setup-pending")
		expect(gcpSetupRunning(connector(stopped), NOW)).toBe(false)
	})
})

describe("gcpScopeRoles", () => {
	const both = { logs_enabled: true, metrics_enabled: true, security_enabled: false }

	it("asks for nothing beyond Owner on a project", () => {
		expect.soft(gcpScopeRoles("project", both)).toEqual([])

		// asks for the sink role with logs and the IAM role with metrics
		expect
			.soft(gcpScopeRoles("organization", both))
			.toEqual(["Logs Configuration Writer", "Organization Administrator"])
		expect
			.soft(
				gcpScopeRoles("folder", {
					logs_enabled: false,
					metrics_enabled: true,
					security_enabled: false,
				}),
			)
			.toEqual(["Folder IAM Admin"])
		expect
			.soft(
				gcpScopeRoles("folder", {
					logs_enabled: true,
					metrics_enabled: false,
					security_enabled: false,
				}),
			)
			.toEqual(["Logs Configuration Writer"])

		// asks for the IAM role and the notification role with security findings, once each
		expect
			.soft(
				gcpScopeRoles("organization", {
					logs_enabled: false,
					metrics_enabled: true,
					security_enabled: true,
				}),
			)
			.toEqual(["Organization Administrator", "Security Center Notification Configurations Editor"])
		expect
			.soft(
				gcpScopeRoles("folder", {
					logs_enabled: false,
					metrics_enabled: false,
					security_enabled: true,
				}),
			)
			.toEqual(["Folder IAM Admin", "Security Center Notification Configurations Editor"])
	})
})

describe("gcpOverlapNote", () => {
	const organization = { scope_type: "organization" as const, scope_id: "123456789012" }

	it("warns a project that it may sit inside a connected organization or folder", () => {
		expect(gcpOverlapNote("project", [organization])).toBe(
			"If this project sits inside an organization or folder you already connected, it is collected twice.",
		)
	})
})

describe("gcpCollectLock", () => {
	const logsOnly = { logs_enabled: true, metrics_enabled: false, security_enabled: false }

	const securityOnly = { logs_enabled: false, metrics_enabled: false, security_enabled: true }

	it("locks metrics off when the deployment cannot read them", () => {
		expect.soft(gcpCollectLock(logsOnly, "metrics", false)).toBe("metrics-unavailable")

		// locks security findings off where metrics are unavailable, as they read the same way
		expect.soft(gcpCollectLock(logsOnly, "security", false)).toBe("metrics-unavailable")
		expect.soft(gcpCollectLock(logsOnly, "security", true)).toBeNull()

		// counts security findings among what keeps a connection collecting
		expect.soft(gcpCollectLock(securityOnly, "security", true)).toBe("last-on")
		expect.soft(gcpCollectLock({ ...logsOnly, security_enabled: true }, "logs", true)).toBeNull()
	})
})

it("gcpDraftEffect", () => {
	// starts a capability only once the script has run
	expect.soft(gcpDraftEffect(connector({ ...fresh, ...NEVER }), "logs", true)).toBe("starts-after-script")
	expect
		.soft(
			gcpDraftEffect(
				connector({ metrics_enabled: false, applied_metrics_enabled: false }),
				"metrics",
				true,
			),
		)
		.toBe("starts-after-script")

	// leaves the removal to the script for a capability already off in Maple
	expect.soft(gcpDraftEffect(connector({ logs_enabled: false }), "logs", false)).toBe("removed-by-script")

	// resumes at once when a capability is turned back on before the script removed it
	expect.soft(gcpDraftEffect(connector({ logs_enabled: false }), "logs", true)).toBe("resumes-now")

	// starts security findings after the script, and stops reading them at once
	expect.soft(gcpDraftEffect(connector(), "security", true)).toBe("starts-after-script")
	expect.soft(gcpDraftEffect(connector({ security_enabled: true }), "security", true)).toBeNull()
	expect.soft(gcpDraftEffect(connector({ security_enabled: true }), "security", false)).toBe("stops-now")
})

describe("gcpRunAsked", () => {
	const RESET = "The subscription wraps each entry. Run the setup script again: it resets the subscription."

	it("names the capabilities whose failure asks for the setup script", () => {
		expect(gcpRunAsked(connector({ last_log_error: RESET }), NOW)).toEqual(["logs"])
		expect(
			gcpRunAsked(
				connector({
					last_log_error: RESET,
					last_metrics_error: "Maple can't sign in. Run the setup script and read its last lines.",
					last_metrics_received_at: ago(50),
				}),
				NOW,
			),
		).toEqual(["logs", "metrics"])
	})
})

describe("gcpCreateRequest", () => {
	const draft = (over: Partial<GcpConnectorDraft>): GcpConnectorDraft => ({
		scopeType: "project",
		scopeId: "",
		hostProjectId: "",
		logsEnabled: true,
		metricsEnabled: false,
		securityEnabled: false,
		...over,
	})
	const optIns = { logs_enabled: true, metrics_enabled: false, security_enabled: false }
	const request = (over: Partial<GcpConnectorDraft>) => Option.getOrNull(gcpCreateRequest(draft(over)))

	it("sends a folder or organization with its host project", () => {
		expect
			.soft(
				request({
					scopeType: "organization",
					scopeId: "123456789012",
					hostProjectId: "acme-observability",
				}),
			)
			.toEqual({
				scope_type: "organization",
				scope_id: "123456789012",
				project_id: "acme-observability",
				...optIns,
			})
		expect
			.soft(request({ scopeType: "folder", scopeId: "42", hostProjectId: "acme-observability" }))
			.toEqual({
				scope_type: "folder",
				scope_id: "42",
				project_id: "acme-observability",
				...optIns,
			})

		// needs a numeric ID and a host project for a folder or organization
		expect
			.soft(request({ scopeType: "folder", scopeId: "my-folder", hostProjectId: "acme-prod" }))
			.toBeNull()
		expect.soft(request({ scopeType: "organization", scopeId: "123456789012" })).toBeNull()
		expect
			.soft(request({ scopeType: "organization", scopeId: "123456789012", hostProjectId: "Acme" }))
			.toBeNull()
	})
})

describe("gcpCreateRequest opt-ins", () => {
	const draft = (
		logsEnabled: boolean,
		metricsEnabled: boolean,
		securityEnabled = false,
	): GcpConnectorDraft => ({
		scopeType: "project",
		scopeId: "acme-prod",
		hostProjectId: "",
		logsEnabled,
		metricsEnabled,
		securityEnabled,
	})

	it("sends a security-findings-only connection, which counts as an opt-in", () => {
		expect(Option.getOrNull(gcpCreateRequest(draft(false, false, true)))).toMatchObject({
			logs_enabled: false,
			metrics_enabled: false,
			security_enabled: true,
		})
	})
})
