/** Data the uptime form's tests and lab draw: test runs, monitors to edit, the org's balance. */
import type { V2UptimeMonitorTestResult } from "@maple/domain/http/v2"
import type { MonitorAllowance } from "../../../../page/kit/billing/uptime-allowance"
import { httpMonitor, monitorId } from "../../../../page/kit/uptime/test-monitors"

export const ZONES: ReadonlyArray<string> = ["UTC", "Europe/Paris", "America/New_York"]

export const ALLOWANCE: MonitorAllowance = { included: 10, used: 3, isBilledPastIncluded: true }

export const PASSED_TEST: V2UptimeMonitorTestResult = {
	object: "uptime_monitor.test_result",
	ok: true,
	status_code: 200,
	duration_ms: 96,
	failed_assertion: null,
	error: null,
	headers: {},
	body_prefix: '{"status":"ok"}',
	body_truncated: true,
}

export const FAILED_TEST: V2UptimeMonitorTestResult = {
	...PASSED_TEST,
	ok: false,
	status_code: 503,
	duration_ms: 1500,
	failed_assertion: "Status code 503 is not 2xx",
	error: "Service Unavailable",
	body_prefix: null,
	body_truncated: false,
}

/** A POST check with a saved body: its headers and body open. */
export const POST_MONITOR = httpMonitor({
	id: monitorId(5),
	config: {
		type: "http",
		url: "https://api.acme.dev/checkout/health",
		method: "POST",
		headers: { authorization: "Bearer x" },
		body: '{"ping":true}',
		assertions: [],
		timeout_ms: 10000,
	},
})

export const MULTISTEP_MONITOR = httpMonitor({
	id: monitorId(6),
	name: "checkout-flow",
	kind: "multistep",
	config: {
		type: "multistep",
		steps: [
			{
				name: "Log in",
				method: "POST",
				url: "https://api.acme.dev/login",
				headers: {},
				assertions: [],
			},
			{ name: "Read cart", url: "https://api.acme.dev/cart", headers: {}, assertions: [] },
		],
	},
})
