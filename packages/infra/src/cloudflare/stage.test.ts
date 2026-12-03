import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import {
	formatMapleDeployment,
	MapleStageError,
	parseMapleDeployment,
	parseMapleDeploymentEffect,
	parseMapleStage,
	parsePreviewResourceName,
	resolveHyperdriveRefId,
	resolveMapleDomains,
	resolvePlanetscaleDatabase,
	resolveRegionAppUrls,
	resolveWorkerName,
	resolveWorkerPlacement,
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

	it("still parses the stages that remain", () => {
		expect(stage("prd")).toEqual({ kind: "prd" })
		expect(stage("pr-123")).toEqual({ kind: "pr", prNumber: 123 })
		expect(stage("dev_makisuo")).toEqual({ kind: "dev", name: "dev-makisuo" })
	})
})

describe("parseMapleDeployment", () => {
	it("reads the region off the stage string, defaulting to us", () => {
		expect(parseMapleDeployment("prd")).toEqual({ stage: { kind: "prd" }, region: "us" })
		expect(parseMapleDeployment("prd-eu")).toEqual({ stage: { kind: "prd" }, region: "eu" })
		expect(parseMapleDeployment(" PRD-EU ")).toEqual({ stage: { kind: "prd" }, region: "eu" })
		expect(parseMapleDeployment("dev_makisuo-eu")).toEqual({
			stage: { kind: "dev", name: "dev-makisuo" },
			region: "eu",
		})
	})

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

	it("fails the Effect variant with a typed MapleStageError instead of throwing", () => {
		const error = Effect.runSync(Effect.flip(parseMapleDeploymentEffect("pr-12-eu")))
		expect(error).toBeInstanceOf(MapleStageError)
		expect(error.rawStage).toBe("pr-12-eu")
	})
})

describe("resolveWorkerName", () => {
	it("leaves us unsuffixed so the existing prd Workers keep their names", () => {
		expect(resolveWorkerName("api", stage("prd"))).toBe("maple-api")
		expect(resolveWorkerName("api", stage("prd"), "us")).toBe("maple-api")
		expect(resolveWorkerName("api", stage("pr-12"), "us")).toBe("maple-api-pr-12")
	})

	it("suffixes eu right after the base, mirroring the AWS names", () => {
		expect(resolveWorkerName("api", stage("prd"), "eu")).toBe("maple-api-eu")
		expect(resolveWorkerName("db", stage("dev_makisuo"), "eu")).toBe("maple-db-eu-dev-dev-makisuo")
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

	it("never matches a prd or dev-stage resource, so a sweep cannot delete one", () => {
		expect(parsePreviewResourceName(resolveWorkerName("api", stage("prd")))).toStrictEqual(Option.none())
		expect(parsePreviewResourceName(resolveWorkerName("api", stage("dev-pr-12")))).toStrictEqual(
			Option.none(),
		)
	})
})

describe("resolveMapleDomains", () => {
	it("gives prd and preview status Workers their own hostname, and dev none", () => {
		expect(resolveMapleDomains({ stage: stage("pr-42"), region: "us" }).status).toBe(
			"status-pr-42.maple.dev",
		)
		expect(resolveMapleDomains({ stage: stage("prd"), region: "us" }).status).toBe(
			"status-pages.maple.dev",
		)
		expect(resolveMapleDomains({ stage: stage("prd"), region: "eu" }).status).toBe(
			"status-pages.eu.maple.dev",
		)
		expect(resolveMapleDomains({ stage: stage("dev_makisuo"), region: "us" }).status).toBeUndefined()
	})

	it("gives the EU instance its own hostnames under eu.maple.dev, and no shared apps", () => {
		const eu = resolveMapleDomains({ stage: stage("prd"), region: "eu" })
		expect(eu).toEqual({
			web: "app.eu.maple.dev",
			api: "api.eu.maple.dev",
			ingest: "ingest.eu.maple.dev",
			sync: "sync.eu.maple.dev",
			electric: "electric.eu.maple.dev",
			chat: "chat.eu.maple.dev",
			status: "status-pages.eu.maple.dev",
		})
		expect(eu.landing).toBeUndefined()
		expect(eu.local).toBeUndefined()
	})

	it("keeps the us production hostnames exactly as they were", () => {
		// `chat` especially: a chat platform's app stores the webhook URL, so it must never move.
		expect(resolveMapleDomains({ stage: stage("prd"), region: "us" })).toEqual({
			web: "app.maple.dev",
			safesightWeb: "app.safesight.dev",
			api: "api.maple.dev",
			ingest: "ingest.maple.dev",
			sync: "sync.maple.dev",
			electric: "electric.maple.dev",
			landing: "maple.dev",
			local: "local.maple.dev",
			chat: "chat.maple.dev",
			status: "status-pages.maple.dev",
		})
	})

	it("gives a PR preview outside us no hostnames rather than the us ones", () => {
		expect(resolveMapleDomains({ stage: stage("pr-12"), region: "eu" })).toEqual({})
	})

	it("gives Safesight a host on US prd and each PR preview, and none on EU or dev", () => {
		expect(resolveMapleDomains({ stage: stage("pr-12"), region: "us" }).safesightWeb).toBe(
			"app-pr-12.safesight.dev",
		)
		expect(resolveMapleDomains({ stage: stage("prd"), region: "eu" }).safesightWeb).toBeUndefined()
		expect(
			resolveMapleDomains({ stage: stage("dev_makisuo"), region: "us" }).safesightWeb,
		).toBeUndefined()
	})

	it("gives a PR preview no chat hostname", () => {
		expect(resolveMapleDomains({ stage: stage("pr-12"), region: "us" }).chat).toBeUndefined()
	})

	it("lists every region's dashboard on prd only", () => {
		expect(resolveRegionAppUrls(stage("prd"))).toEqual({
			us: "https://app.maple.dev",
			eu: "https://app.eu.maple.dev",
		})
		expect(resolveRegionAppUrls(stage("pr-12"))).toEqual({})
		expect(resolveRegionAppUrls(stage("david"))).toEqual({})
	})

	it("lists only Safesight's own US dashboard for the Safesight build", () => {
		expect(resolveRegionAppUrls(stage("prd"), "safesight")).toEqual({ us: "https://app.safesight.dev" })
		expect(resolveRegionAppUrls(stage("pr-12"), "safesight")).toEqual({})
	})
})

describe("region-bound Cloudflare settings", () => {
	it("places an unregioned stack with us and keeps eu apart", () => {
		expect(resolveWorkerPlacement()).toEqual(resolveWorkerPlacement("us"))
		expect(resolveWorkerPlacement("eu")).not.toEqual(resolveWorkerPlacement("us"))
	})
})

describe("resolveHyperdriveRefId", () => {
	it("hands the production configs to no stage but prd", () => {
		// `stg` used to be handed `maple-prd` too, which is why the stage is gone.
		expect(resolveHyperdriveRefId(stage("pr-123"), "api")).toBeUndefined()
		expect(resolveHyperdriveRefId(stage("dev_makisuo"), "api")).toBeUndefined()
	})
})

describe("resolvePlanetscaleDatabase", () => {
	it("names an unregioned stack's database after us and gives eu its own", () => {
		expect(resolvePlanetscaleDatabase()).toBe(resolvePlanetscaleDatabase("us"))
		expect(resolvePlanetscaleDatabase("eu")).not.toBe(resolvePlanetscaleDatabase("us"))
	})
})
