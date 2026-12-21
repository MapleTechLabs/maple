import { effectUiHtml } from "@maple/views/testing/render"
import { describe, expect, test } from "vitest"
import { ApprovalCard } from "./view-cards"

describe("approval card arguments", () => {
	test("explains probe scope, access and automatic follow-up before approval", async () => {
		const html = await effectUiHtml((h) =>
			ApprovalCard(h, {
				toolName: "investigate_probe",
				input: {
					service: "checkout",
					environment: "prod",
					target: "charge",
					parameter: "provider",
					question: "Which route is slow?",
					trace_id: "0123456789abcdef0123456789abcdef",
					reference_trace_id: "11111111111111111111111111111111",
					if_supported: "Check the affected route.",
					if_refuted: "Inspect the shared network.",
					span_name: "payments.charge",
					comparison: { kind: "latency", threshold_ms: 40 },
				},
				timeZone: "UTC",
				resolved: undefined,
				isRawOpen: false,
				isDeciding: false,
				onToggleRaw: "toggle",
				onApprove: "approve",
				onDeny: "deny",
			}),
		)
		for (const text of [
			"checkout",
			"prod",
			"charge",
			"provider",
			"Which route is slow?",
			"/traces/0123456789abcdef0123456789abcdef",
			"/traces/11111111111111111111111111111111",
			"If supported",
			"If refuted",
			"Check the affected route.",
			"Inspect the shared network.",
			"payments.charge",
			"below vs. at or above 40 ms",
			"60 seconds",
			"5 events",
			"share with Maple AI",
			"continues this investigation automatically",
		])
			expect(html).toContain(text)
	})
})
