// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// GitHub's card for a member without `integrations:manage`: every switch is locked and says why, and
// a toggle sent anyway writes nothing.
import { HtmlLocator } from "@effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { MEMBER } from "../detail/piece-states"
import { GithubCardMessage as Msg } from "./github"
import { given, run, story } from "./github-scene"
import type { GithubCase } from "./github-states"

const role = HtmlLocator.role
const AS_MEMBER: GithubCase = { status: "connected", grants: MEMBER }

describe("GitHub card grants", () => {
	it("a member sees every switch locked, with the permission it needs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(AS_MEMBER)
					s.expect(role("switch", { name: "CI traces and logs" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(role("switch", { name: "Audit log" })).toHaveAttribute("aria-disabled", "true")
					s.expect(role("switch", { name: "Force pushes" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(
						role("group", { name: Policy.denialFor("integrations:manage").message }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member's toggles write nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(AS_MEMBER)
					s.send(Msg.ToggledCiTraces())
					s.send(Msg.ToggledAuditLog())
					s.send(Msg.ToggledAuditCategory({ id: "securityAlerts" }))
					expect(s.pending).toHaveLength(0)
					expect(s.model.ciTraces).toBe(null)
					expect(s.model.auditLog).toBe(null)
					expect(s.model.auditCategories).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("integrations:manage alone unlocks the switches", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						status: "connected",
						grants: ["telemetry:read", "integrations:manage"],
					})
					s.expect(role("switch", { name: "Audit log" })).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
