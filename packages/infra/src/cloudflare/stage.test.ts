import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import {
	formatMapleDeployment,
	parseMapleDeployment,
	parseMapleStage,
	parsePreviewResourceName,
	shouldMintShadowToken,
	resolveWorkerName,
} from "./stage.ts"

const stage = (name: string) => parseMapleStage(name)

describe("parseMapleStage", () => {
	it("rejects the removed stg stage instead of parsing it as a dev stage", () => {
		// `stg` matches the dev-stage pattern, so removing its case alone would
		// have silently produced a `maple-*-dev-stg` stack.
		expect(() => stage("stg")).toThrow(/"stg" stage was removed/)
		expect(() => stage(" STG ")).toThrow(/"stg" stage was removed/)
	})

	it("rejects the spellings someone types from memory, which match the same pattern", () => {
		expect(() => stage("staging")).toThrow(/"staging" stage was removed/)
		expect(() => stage("Staging")).toThrow(/"staging" stage was removed/)
		expect(() => stage("stage")).toThrow(/"stage" stage was removed/)
	})
})

describe("parseMapleDeployment", () => {
	it("keeps PR previews on the us instance", () => {
		expect(parseMapleDeployment("pr-12")).toEqual({ stage: { kind: "pr", prNumber: 12 }, region: "us" })
		expect(() => parseMapleDeployment("pr-12-eu")).toThrow(/PR previews deploy to the us instance/)
	})

	it("round-trips through formatMapleDeployment, which is what the deploy summary prints", () => {
		for (const raw of ["prd", "prd-eu", "pr-12", "dev-makisuo", "dev-makisuo-eu"]) {
			expect(formatMapleDeployment(parseMapleDeployment(raw))).toBe(raw)
		}
	})

	it("still rejects the removed stg stage under either region", () => {
		expect(() => parseMapleDeployment("stg-eu")).toThrow(/"stg" stage was removed/)
	})
})

describe("parsePreviewResourceName", () => {
	it("reads back the base and PR number resolveWorkerName put into a preview's name", () => {
		for (const base of ["api", "db", "replay-blobs", "electric-sync"]) {
			expect(parsePreviewResourceName(resolveWorkerName(base, stage("pr-12")))).toStrictEqual(
				Option.some({ base, prNumber: "12" }),
			)
		}
	})
})

it("mints the internal shadow token only for the US production run phase", () => {
	const prod = { stage: { kind: "prd" }, region: "us" } as const
	expect(shouldMintShadowToken(prod, "run")).toBe(true)
	for (const phase of [undefined, "", "bootstrap", "RUN"])
		expect(shouldMintShadowToken(prod, phase)).toBe(false)
	expect(shouldMintShadowToken({ ...prod, region: "eu" }, "run")).toBe(false)
	expect(shouldMintShadowToken({ ...prod, stage: { kind: "pr", prNumber: 1 } }, "run")).toBe(false)
	expect(shouldMintShadowToken({ ...prod, stage: { kind: "dev", name: "local" } }, "run")).toBe(false)
})
