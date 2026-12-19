import { expect, it } from "vitest"
import { String as Str } from "effect"
import { clusterLogPatterns, makeLogTemplateMiner } from "./mine-log-patterns"

it("mine-log-patterns", () => {
	{
		// masks UUIDs, IPs, hex values, and emails identically to the unanchored patterns
		const miner = makeLogTemplateMiner()
		expect
			.soft(miner.addLogMessage("client 192.168.1.1 connected to 10.0.0.1:8080").templateMined)
			.toBe("client <ip> connected to <ip>:8080")
		expect.soft(miner.addLogMessage("version 1234.5678.9012.3456").templateMined).toBe("version <ip>")
		expect
			.soft(
				miner.addLogMessage(
					"user alice.smith+tag@sub.example.com notified mailto:bob_1@example.co.uk",
				).templateMined,
			)
			.toBe("user <email> notified mailto:<email>")
		expect
			.soft(
				miner.addLogMessage("req 550e8400-e29b-41d4-a716-446655440000 addr 0xdeadBEEF").templateMined,
			)
			.toBe("req <uuid> addr <hex>")
	}
	{
		// handles 50k-digit and 50k-letter adversarial log bodies in linear time
		const miner = makeLogTemplateMiner()
		const longDigits = `${Str.repeat(50_000)("9")}.1.1`
		const longLetters = `${Str.repeat(50_000)("a")}@host`

		const start = performance.now()
		const digitsRes = miner.addLogMessage(longDigits)
		const lettersRes = miner.addLogMessage(longLetters)
		const elapsedMs = performance.now() - start

		expect.soft(digitsRes.templateMined).toBe(longDigits)
		expect.soft(lettersRes.templateMined).toBe(longLetters)
		expect.soft(elapsedMs).toBeLessThan(500)
	}
	{
		// clusters repeated bodies and updates templates when a new token generalizes a cluster
		const { patterns, clusterCount } = clusterLogPatterns([
			{ body: "GET /api/orders 200 ok", severityText: "INFO", serviceName: "api" },
			{ body: "GET /api/orders 200 ok", severityText: "INFO", serviceName: "api" },
			{ body: "GET /api/users 200 ok", severityText: "INFO", serviceName: "api" },
		])
		expect.soft(clusterCount).toBe(1)
		expect.soft(patterns).toHaveLength(1)
		expect.soft(patterns[0]).toMatchObject({
			template: "GET <*> 200 ok",
			count: 3,
		})
	}
})
