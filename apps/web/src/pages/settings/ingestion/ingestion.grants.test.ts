import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { CredentialRow, CredentialRowEvents } from "../../../kit/CredentialRow"
import { DEFAULT_QUICK_START_STATE } from "../../onboarding/model/quick-start-state"
import * as fx from "./fixture-ingestion"
import { ShowToast } from "../../../app-requests"
import { IngestionTab, MoveIngestRules, RefreshIngestion, ToggleMapping } from "./IngestionTab"
import { IngestionTabMessage as Msg } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const props = (grants: ReadonlyArray<Policy.Permission>) => ({
	orgId: "org_parity",
	orgKey: "org_parity",
	grants,
	timeZone: "UTC",
	pinnedNamespace: null,
	isHosted: true,
})

/** A custom role that may roll keys and nothing else here: each control follows its own permission. */
const KEY_ROLLER: ReadonlyArray<Policy.Permission> = [
	...Policy.grantsOf(["org:member"]),
	"ingest_keys:view",
	"ingest_keys:roll",
]

const ROLES = [
	["an admin", Policy.grantsOf(["org:admin"])],
	["an engineer", Policy.grantsOf(["org:engineer"])],
	["a member", Policy.grantsOf(["org:member"])],
	["an analyst", Policy.grantsOf(["org:analyst"])],
	["a custom role that rolls keys", KEY_ROLLER],
] as const

describe("/settings Ingestion grants", () => {
	it("sees each control as its permission allows", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(IngestionTab, props(grants))
						s.loaded("overview", fx.overviewRows())
						s.loaded("keys", fx.ingestKeys())
						s.loaded("recommendations", [fx.renameRecommendation()])
						s.loaded("mappings", [fx.attributeMapping()])
						s.loaded("rules", fx.ingestRules())
						s.loaded("stats", fx.ingestRuleStats())
						s.loaded("suggestions", fx.ingestRuleSuggestions())
						s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
						// Members with `ingest_keys:view_public` see the public key under "Endpoint & keys";
						// engineers/admins with `ingest_keys:view` see both keys.
						const canSeeAnyKey =
							Policy.can(grants, "ingest_keys:view") ||
							Policy.can(grants, "ingest_keys:view_public")
						s.expect(
							HtmlLocator.role("heading", {
								name: canSeeAnyKey ? "Endpoint & keys" : "Endpoint",
							}),
						).toExist()
						if (canSeeAnyKey) {
							s.childEmit(CredentialRow, "key-public", CredentialRowEvents.ToggledVisibility())
						} else {
							expect(
								() =>
									s.childEmit(
										CredentialRow,
										"key-public",
										CredentialRowEvents.ToggledVisibility(),
									),
								String(_name),
							).toThrow()
						}
						if (Policy.can(grants, "ingest_keys:view")) {
							s.childEmit(CredentialRow, "key-private", CredentialRowEvents.ToggledVisibility())
						} else {
							expect(
								() =>
									s.childEmit(
										CredentialRow,
										"key-private",
										CredentialRowEvents.ToggledVisibility(),
									),
								String(_name),
							).toThrow()
						}
						const canMap = Policy.can(grants, "attribute_mappings:manage")
						s.expect(HtmlLocator.role("button", { name: "Add mapping" })).toBeDisabled(!canMap)
						s.expect(HtmlLocator.role("button", { name: "Apply fix" })).toBeDisabled(!canMap)
						s.expect(HtmlLocator.role("button", { name: "Dismiss" })).toBeDisabled(
							!Policy.can(grants, "recommendations:triage"),
						)
						// Adding a rule is a link to the editor, or the same label disabled.
						if (Policy.can(grants, "ingest_rules:manage"))
							s.expect(HtmlLocator.role("link", { name: "Add rule" })).toExist()
						else s.expect(HtmlLocator.role("button", { name: "Add rule" })).toBeDisabled()
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})
})

describe("/settings Ingestion grants in the update", () => {
	it.each(ROLES)("%s gets a write only with its permission", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(IngestionTab, props(grants))
					s.loaded("overview", fx.overviewRows())
					s.loaded("keys", fx.ingestKeys())
					s.loaded("recommendations", [fx.renameRecommendation()])
					s.loaded("mappings", [fx.attributeMapping()])
					s.loaded("rules", fx.ingestRules())
					s.loaded("stats", fx.ingestRuleStats())
					s.loaded("suggestions", fx.ingestRuleSuggestions())
					s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
					s.send(Msg.ClickedRegenerateKey({ kind: "public" }))
					expect(s.model.isRollOpen).toBe(Policy.can(grants, "ingest_keys:roll"))
					const mapping = fx.attributeMapping().id
					if (Policy.can(grants, "attribute_mappings:manage")) {
						s.send(Msg.ToggledMapping({ id: mapping })).expectExact(ToggleMapping)
						s.resolve(ToggleMapping, Msg.FailedToggleMapping({ id: mapping, error: "down" }))
						s.resolve(ShowToast, Component.noop)
					} else s.send(Msg.ToggledMapping({ id: mapping })).expectNone()
					const rule = fx.ingestRules()[1]?.id
					if (rule === undefined) return
					if (Policy.can(grants, "ingest_rules:manage")) {
						s.send(Msg.PickedRuleAction({ id: rule, value: "up" })).expectExact(MoveIngestRules)
						s.resolve(MoveIngestRules, Msg.FailedMoveRules({ error: "down" }))
						s.resolve(RefreshIngestion, Component.noop)
						s.resolve(ShowToast, Component.noop)
					} else s.send(Msg.PickedRuleAction({ id: rule, value: "up" })).expectNone()
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("a failed telemetry read is not a first run", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(IngestionTab, props(Policy.grantsOf(["org:admin"])))
				s.loadFailed("overview", toLoadFailure(new globalThis.Error("network")))
				s.loaded("keys", fx.ingestKeys())
				s.loaded("recommendations", [])
				s.loaded("mappings", [])
				s.loaded("rules", fx.ingestRules())
				s.loaded("stats", fx.ingestRuleStats())
				s.loaded("suggestions", fx.ingestRuleSuggestions())
				s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
				s.expect(HtmlLocator.role("heading", { name: "Add another service" })).toExist()
				s.loaded("overview", [])
				s.expect(HtmlLocator.role("heading", { name: "Send your first telemetry" })).toExist()
			}),
		),
	).resolves.toBeUndefined())
