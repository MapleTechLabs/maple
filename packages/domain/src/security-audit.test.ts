import { Array as Arr, Order } from "effect"
import { expect, it } from "vitest"
import {
	SECURITY_AUDIT_MODELS,
	securityAuditIntelligenceLevel,
	securityAuditModelOption,
	securityAuditPriceLevel,
	securityAuditRanModelLabel,
	type SecurityAuditModelOption,
} from "./security-audit"

const priced = (inputUsd: number, outputUsd: number) => ({ inputUsd, outputUsd })

it("securityAuditPriceLevel", () => {
	// never rates a cheaper model above a dearer one
	const byBlendedPrice = Order.mapInput(
		Order.Number,
		(model: SecurityAuditModelOption) => 3 * model.inputUsd + model.outputUsd,
	)
	const levels = Arr.map(Arr.sort(SECURITY_AUDIT_MODELS, byBlendedPrice), securityAuditPriceLevel)
	expect.soft(levels).toEqual(Arr.sort(levels, Order.Number))

	// spans 1 for sub-dollar models to 5 for the dearest frontier tier
	expect.soft(securityAuditPriceLevel(priced(0.1, 0.5))).toBe(1)
	expect.soft(securityAuditPriceLevel(priced(2, 10))).toBe(3)
	expect.soft(securityAuditPriceLevel(priced(4, 20))).toBe(4)
	expect.soft(securityAuditPriceLevel(priced(15, 75))).toBe(5)

	// weighs input above output, since audit agents mostly read
	expect
		.soft(securityAuditPriceLevel(priced(1, 0.1)))
		.toBeGreaterThan(securityAuditPriceLevel(priced(0.1, 1)))
})

it("securityAuditIntelligenceLevel", () => {
	// never rates a lower-scoring model above a higher-scoring one
	const byScore = Order.mapInput(Order.Number, (model: SecurityAuditModelOption) => model.intelligenceIndex)
	const levels = Arr.map(Arr.sort(SECURITY_AUDIT_MODELS, byScore), securityAuditIntelligenceLevel)
	expect.soft(levels).toEqual(Arr.sort(levels, Order.Number))

	// spans 1 for small models to 5 for the top of the leaderboard
	expect.soft(securityAuditIntelligenceLevel({ intelligenceIndex: 10 })).toBe(1)
	expect.soft(securityAuditIntelligenceLevel({ intelligenceIndex: 30 })).toBe(3)
	expect.soft(securityAuditIntelligenceLevel({ intelligenceIndex: 65 })).toBe(5)
})

it("names a retired model on the runs it did, and its successor where a saved pick runs next", () => {
	const retired = "anthropic/claude-sonnet-5.5"
	expect(securityAuditRanModelLabel(retired)).toBe("Claude Sonnet 5.5")
	expect(securityAuditModelOption(retired)?.label).toBe("Claude Sonnet 5.6")
	expect(securityAuditRanModelLabel("acme/unknown")).toBe("acme/unknown")
})
