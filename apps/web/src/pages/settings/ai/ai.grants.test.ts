// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { seededAiTab } from "./AiTab"
import { keyDocument, providerDocument, triageDocument } from "./fixture-ai"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ANALYST = Policy.grantsOf(["org:analyst"])
const KEYS_ONLY: ReadonlyArray<Policy.Permission> = [...ANALYST, "llm_keys:manage"]
const TRIAGE_ONLY: ReadonlyArray<Policy.Permission> = [...ANALYST, "ai_triage:configure"]
const BOTH: ReadonlyArray<Policy.Permission> = [...ANALYST, "llm_keys:manage", "ai_triage:configure"]

describe("/settings AI grants", () => {
	it.each([
		["the key's permission alone", KEYS_ONLY],
		["auto-triage's permission alone", TRIAGE_ONLY],
		["both", BOTH],
		["an admin", Policy.grantsOf(["org:admin"])],
	] as const)(
		"with %s the provider follows llm_keys:manage and auto-triage follows ai_triage:configure",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(seededAiTab({ picked: "openrouter" }), {
							orgId: "org_parity",
							grants,
							isTriageAvailable: true,
						})
						s.loaded("key", keyDocument(false, false))
						s.loaded("triage", triageDocument())
						s.loaded("provider", providerDocument())
						const keyDenial = Locator.text(Policy.denialFor("llm_keys:manage").message)
						const triageDenial = Locator.text(Policy.denialFor("ai_triage:configure").message)
						const toggle = HtmlLocator.role("switch", { name: "Investigate new incidents" })
						if (Policy.can(grants, "llm_keys:manage")) {
							s.expect(keyDenial).toBeAbsent()
							s.expect(HtmlLocator.role("radiogroup", { name: "Model provider" })).toExist()
						} else {
							s.expect(keyDenial).toExist()
							s.expect(HtmlLocator.role("radiogroup", { name: "Model provider" })).toBeAbsent()
						}
						if (Policy.can(grants, "ai_triage:configure")) {
							s.expect(triageDenial).toBeAbsent()
							s.expect(toggle).toHaveAttribute("tabindex", "0")
						} else {
							s.expect(triageDenial).toExist()
							s.expect(toggle).toHaveAttribute("aria-disabled", "true")
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("Add to plan is a plan change: locked without billing:manage", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(seededAiTab({ picked: "openrouter" }), {
						orgId: "org_parity",
						grants: KEYS_ONLY,
						isTriageAvailable: true,
					})
					s.loaded("key", keyDocument(false, false))
					s.loaded("provider", providerDocument())
					s.loaded("triage", triageDocument())
					s.loaded("provider", providerDocument())
					s.expect(HtmlLocator.role("button", { name: "Add to plan" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

it("picks a provider by clicking its card", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(seededAiTab({ picked: null }), {
					orgId: "org_parity",
					grants: BOTH,
					isTriageAvailable: true,
				})
				s.loaded("key", keyDocument(false, false))
				s.loaded("triage", triageDocument())
				s.loaded("provider", providerDocument())
				const identity = HtmlLocator.role("button", { name: "Workload identity" })
				s.expect(identity).toBeAbsent()
				s.click(HtmlLocator.role("radio", { name: /Your Anthropic key/ }))
				// The pick opens that card's own form, which is what a click that only moved the
				// highlight would never do.
				s.expect(identity).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("shows the federation contract in the card, subject included", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(seededAiTab({ picked: "custom" }), {
					orgId: "org_parity",
					grants: BOTH,
					isTriageAvailable: true,
				})
				s.loaded("key", keyDocument(false, false))
				s.loaded("triage", triageDocument())
				s.loaded("provider", providerDocument())
				s.click(HtmlLocator.role("button", { name: "Workload identity" }))
				// The tutorial the setup needs: what to trust, and which subject to pin.
				s.expect(Locator.text("https://api.maple.test/_api/oidc/models")).toExist()
				s.expect(Locator.text("maple-models")).toExist()
				s.expect(Locator.text("org:org_parity:custom:model")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})
})
