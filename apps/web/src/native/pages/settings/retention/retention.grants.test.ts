// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { READ_ONLY_NOTE } from "../../../../page/kit/retention"
import { retentionPolicy, retentionSources } from "./fixture-retention"
import { RetentionTab } from "./RetentionTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])

const scene = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RetentionTab, {
			orgId: "org_parity",
			grants,
			timeZone: "UTC",
			canOpenDataPlatform: false,
		})
		s.loaded("policy", retentionPolicy())
		s.loaded("sources", retentionSources())
		return s
	})

describe("/settings Retention grants", () => {
	it.each([
		["an admin", ADMIN],
		["a member", MEMBER],
		["a custom role with retention:manage", [...ANALYST, "retention:manage"] as const],
	] as const)("%s changes a period only with `retention:manage`", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(grants)
					const logs = HtmlLocator.role("combobox", { name: "Logs" })
					if (Policy.can(grants, "retention:manage")) {
						s.expect(logs).toExist()
						s.expect(Locator.text(READ_ONLY_NOTE)).toBeAbsent()
					} else {
						s.expect(logs).toBeDisabled()
						s.expect(Locator.text(READ_ONLY_NOTE)).toExist()
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each([
		["an admin", ADMIN],
		["an analyst", ANALYST],
		["a custom role with sources:manage", [...ANALYST, "sources:manage"] as const],
	] as const)("%s is pointed at a source's settings only with `sources:manage`", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(grants)
					const link = HtmlLocator.role("link", { name: "checkout-api" })
					const pointer = Locator.text("from its Settings tab", { exact: false })
					if (Policy.can(grants, "sources:manage")) {
						s.expect(link).toExist()
						s.expect(pointer).toExist()
					} else {
						s.expect(link).toBeAbsent()
						s.expect(Locator.text("checkout-api")).toExist()
						s.expect(pointer).toBeAbsent()
					}
				}),
			),
		).resolves.toBeUndefined()
	})
})
