import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option } from "effect"
import { TestClock } from "effect/testing"
import { IAM6_CONTROL_FINDING } from "./asff-samples"
import { batchesBefore, normalizeSecurityHub } from "./aws-security-readers"

describe("batchesBefore", () => {
	it.effect("starts no batch past the deadline and keeps what the earlier ones found", () =>
		Effect.gen(function* () {
			const ids = Arr.makeBy(30, (index) => `f-${index}`)
			// Each batch takes ten seconds and finds its first id only.
			const read = yield* batchesBefore(ids, 10, 15_000, (chunk) =>
				Effect.as(TestClock.adjust("10 seconds"), Arr.take(chunk, 1)),
			)
			assert.deepStrictEqual(read.found, ["f-0", "f-10"])
			// The third batch never ran, so its ids are neither found nor missing.
			assert.deepStrictEqual(read.queried, Arr.take(ids, 20))
		}),
	)
})

describe("normalizeSecurityHub", () => {
	const NOW = Date.parse("2026-11-17T00:00:00Z")
	const read = (finding: Parameters<typeof normalizeSecurityHub>[0]) =>
		Option.getOrUndefined(normalizeSecurityHub(finding, NOW))

	it("keeps a failed control's id, requirements and status as columns", () => {
		{
			const finding = read({
				...IAM6_CONTROL_FINDING,
				Compliance: {
					...IAM6_CONTROL_FINDING.Compliance,
					RelatedRequirements: [...IAM6_CONTROL_FINDING.Compliance.RelatedRequirements],
					AssociatedStandards: [...IAM6_CONTROL_FINDING.Compliance.AssociatedStandards],
				},
				Types: [...IAM6_CONTROL_FINDING.Types],
				Resources: [...IAM6_CONTROL_FINDING.Resources],
			})
			assert.deepStrictEqual(
				[
					finding?.status,
					finding?.securityControlId,
					finding?.complianceStatus,
					finding?.relatedRequirements,
				],
				["active", "IAM.6", "FAILED", [...IAM6_CONTROL_FINDING.Compliance.RelatedRequirements]],
			)
		}
		{
			// reads a passed control as resolved, with its result kept
			const finding = read({
				...IAM6_CONTROL_FINDING,
				Compliance: {
					Status: "PASSED",
					SecurityControlId: "IAM.6",
					RelatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/1.6"],
				},
				Types: [...IAM6_CONTROL_FINDING.Types],
				Resources: [...IAM6_CONTROL_FINDING.Resources],
			})
			assert.deepStrictEqual([finding?.status, finding?.complianceStatus], ["resolved", "PASSED"])
		}
		{
			// leaves the control columns empty for a finding that is not a control result
			const finding = read({
				...IAM6_CONTROL_FINDING,
				Compliance: undefined,
				Types: [...IAM6_CONTROL_FINDING.Types],
				Resources: [...IAM6_CONTROL_FINDING.Resources],
			})
			assert.deepStrictEqual(
				[finding?.securityControlId, finding?.complianceStatus, finding?.relatedRequirements],
				[null, null, []],
			)
		}
	})
})
