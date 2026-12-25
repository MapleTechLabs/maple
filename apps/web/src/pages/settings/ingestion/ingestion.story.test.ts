import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Ref, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../../onboarding/model/quick-start-state"

import { ShowToast } from "../../../app-requests"
import * as fx from "./fixture-ingestion"
import {
	ApplyRecommendation,
	DeleteMapping,
	IngestionTab,
	type IngestPollPhase,
	ingestPollTicks,
	RefreshIngestion,
	RollIngestKey,
	SaveQuickStartFramework,
	ToggleIngestRule,
} from "./IngestionTab"
import {
	MappingDialog,
	MappingDialogEvents,
	MappingDialogMessage,
	SaveAttributeMapping,
} from "./MappingDialog"
import { IngestionTabMessage as Msg } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const props = (grants = Policy.grantsOf(["org:admin"])) => ({
	orgId: "org_parity",
	orgKey: "org_parity",
	grants,
	timeZone: "UTC",
	pinnedNamespace: null,
	isHosted: true,
})

const loaded = (grants = Policy.grantsOf(["org:admin"])) =>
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
		return s
	})

const RULES = fx.ingestRules()
const FIRST = RULES[0]

describe("Ingestion tab", () => {
	it("a regenerate asks first, holds the dialog while it runs, then reads the keys again", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedRegenerateKey({ kind: "private" }))
				expect(s.model).toMatchObject({ isRollOpen: true, rollType: "private" })
				s.send(Msg.ClickedConfirmRoll()).expectExact(RollIngestKey)
				expect(argsOf(s)).toEqual({ kind: "private" })
				s.keepPending(RollIngestKey)
				s.send(Msg.ClickedConfirmRoll())
				s.send(Msg.ClosedRoll())
				expect(s.model.isRollOpen).toBe(true)
				s.resolve(RollIngestKey, Msg.RolledKey({ kind: "private" }))
				expect(s.model).toMatchObject({ isRollOpen: false, isRolling: false })
				expect(argsOf(s)).toEqual({ reads: ["keys"] })
				s.resolve(RefreshIngestion, Component.noop)
				expect(argsOf(s)).toMatchObject({
					type: "success",
					title: expect.stringContaining("Private key"),
				})
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// applying a rename creates its mapping once, then reads recommendations and mappings again
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				const id = fx.renameRecommendation().id
				s.send(Msg.ClickedApplyRecommendation({ id })).expectExact(ApplyRecommendation)
				expect(argsOf(s)).toEqual({
					id,
					sourceKey: "http.status_code",
					canonicalKey: "http.response.status_code",
				})
				s.keepPending(ApplyRecommendation)
				s.send(Msg.ClickedApplyRecommendation({ id }))
				s.send(Msg.ClickedDismissRecommendation({ id }))
				expect(s.pending).toHaveLength(1)
				s.resolve(
					ApplyRecommendation,
					Msg.CompletedRecommendationAction({ id, action: "apply", label: "a → b" }),
				)
				expect(s.model.pendingRecommendations).toEqual([])
				expect(argsOf(s)).toEqual({ reads: ["recommendations", "mappings"] })
				s.resolve(RefreshIngestion, Component.noop)
				expect(argsOf(s)).toMatchObject({ title: "Mapping created: a → b" })
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// a picked framework shows at once and is stored with the org's quick start
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedFramework({ framework: "python" })).expectExact(SaveQuickStartFramework)
				expect(argsOf(s)).toEqual({
					storageKey: "maple-onboarding-v6-org_parity",
					framework: "python",
				})
				expect(s.model.framework).toBe("python")
				s.resolve(SaveQuickStartFramework, Msg.SavedFramework())
			}),
		)

		// a deleted mapping closes its dialog, reads the lists again and toasts
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				const mapping = fx.attributeMapping()
				s.send(Msg.PickedMappingAction({ id: mapping.id, value: "delete" }))
				s.send(Msg.ClickedConfirmMappingDelete()).expectExact(DeleteMapping)
				s.keepPending(DeleteMapping)
				// Escape while the delete runs keeps the dialog up.
				s.send(Msg.ClosedMappingDelete())
				expect(s.model.isMappingDeleteOpen).toBe(true)
				s.resolve(DeleteMapping, Msg.DeletedMapping())
				expect(s.model.isMappingDeleteOpen).toBe(false)
				expect(argsOf(s)).toEqual({ reads: ["mappings", "recommendations"] })
				s.resolve(RefreshIngestion, Component.noop)
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// a rule toggle in flight ignores a second click, and a failure toasts
		await run(
			Effect.gen(function* () {
				if (FIRST === undefined) return
				const s = yield* loaded()
				s.send(Msg.ToggledRule({ id: FIRST.id })).expectExact(ToggleIngestRule)
				expect(argsOf(s)).toEqual({ id: FIRST.id, isEnabled: false })
				s.keepPending(ToggleIngestRule)
				s.send(Msg.ToggledRule({ id: FIRST.id }))
				expect(s.pending).toHaveLength(1)
				s.resolve(ToggleIngestRule, Msg.FailedToggleRule({ id: FIRST.id, error: "down" }))
				expect(s.model.pendingRules).toEqual([])
				expect(argsOf(s)).toMatchObject({ title: "Couldn't update ingest rule" })
				s.resolve(ShowToast, Component.noop)
			}),
		)
	})

	it("Try again under the recommendations reads them again, not only the mappings", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedRetryMappings()).expectExact(RefreshIngestion)
				expect(argsOf(s)).toEqual({ reads: ["mappings", "recommendations"] })
				s.resolve(RefreshIngestion, Component.noop)
			}),
		))

	it("an idle tab polls 90 times in its first waiting hour, 60 after, and 12 an hour while receiving", () => {
		const ticksIn = (phase: IngestPollPhase, hours: number) =>
			Effect.gen(function* () {
				const ticks = yield* Ref.make(0)
				yield* Effect.forkChild(
					Stream.runForEach(ingestPollTicks(phase), () => Ref.update(ticks, (n) => n + 1)),
				)
				yield* Effect.yieldNow
				return yield* Effect.forEach(Arr.range(1, hours), () =>
					Effect.gen(function* () {
						yield* TestClock.adjust("1 hour")
						return yield* Ref.getAndSet(ticks, 0)
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise)
		return Promise.all([ticksIn("waiting", 2), ticksIn("receiving", 2)]).then(([waiting, receiving]) => {
			expect(waiting).toEqual([90, 60])
			expect(receiving).toEqual([12, 12])
		})
	})
})

const dialogProps = (editing: ReturnType<typeof fx.attributeMapping> | null) => ({
	orgId: "org_parity",
	editing,
	open: true,
})

describe("Mapping dialog", () => {
	it("an incomplete form sends nothing; a complete one creates the mapping with trimmed keys", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(MappingDialog, dialogProps(null))
				s.keepPending("spanKeys")
				s.keepPending("resourceKeys")
				s.send(MappingDialogMessage.ChangedName({ value: "Promote team" }))
				s.send(MappingDialogMessage.ClickedSave()).expectNone()
				s.send(MappingDialogMessage.ChangedKey({ field: "sourceKey", value: " labels.team " }))
				s.send(MappingDialogMessage.ChangedKey({ field: "targetKey", value: "team" }))
				s.send(MappingDialogMessage.PickedSourceContext({ value: "resource" }))
				s.send(MappingDialogMessage.ClickedSave()).expectExact(SaveAttributeMapping)
				expect(argsOf(s)).toEqual({
					editingId: null,
					payload: {
						name: "Promote team",
						source_context: "resource",
						source_key: "labels.team",
						target_key: "team",
						operation: "copy",
					},
				})
				s.resolve(
					SaveAttributeMapping,
					MappingDialogMessage.SavedMapping({ isCreate: true }),
				).emitted(MappingDialogEvents.Saved({ isCreate: true }))
			}),
		))
})

describe("Ingestion tab, from the Foldkit scene tests", () => {
	it("reveal toggles one key at a time", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ToggledKeyReveal({ kind: "public" }))
				expect(s.model.revealedKeys).toEqual(["public"])
				s.send(Msg.ToggledKeyReveal({ kind: "private" }))
				s.send(Msg.ToggledKeyReveal({ kind: "public" }))
				expect(s.model.revealedKeys).toEqual(["private"])
			}),
		))

	it("claims nothing about telemetry until the first read answers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(IngestionTab, props())
					s.expect(Locator.text("Checking for telemetry")).toExist()
					s.expect(Locator.text("Send your first telemetry")).toBeAbsent()
					s.loaded("overview", [])
					s.expect(Locator.text("Waiting for telemetry")).toExist()
					s.expect(Locator.text("nothing received in the last hour")).toExist()
					s.expect(Locator.text("Send your first telemetry")).toExist()
					s.loaded("keys", fx.ingestKeys())
					s.loaded("recommendations", [])
					s.loaded("mappings", [])
					s.loaded("rules", fx.ingestRules())
					s.loaded("stats", fx.ingestRuleStats())
					s.loaded("suggestions", fx.ingestRuleSuggestions(0))
					s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each([
		["hosted Maple", true],
		["a self-hosted install", false],
	] as const)("%s offers PrivateLink only when hosted", async (_name, isHosted) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(IngestionTab, { ...props(), isHosted })
					s.loaded("overview", fx.overviewRows())
					s.loaded("keys", fx.ingestKeys())
					s.loaded("recommendations", [])
					s.loaded("mappings", [])
					s.loaded("rules", fx.ingestRules())
					s.loaded("stats", fx.ingestRuleStats())
					s.loaded("suggestions", fx.ingestRuleSuggestions(0))
					s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
					const link = HtmlLocator.role("link", { name: "Request PrivateLink" })
					if (isHosted) s.expect(link).toHaveAttribute("href", /^mailto:support@maple\.dev/)
					else s.expect(link).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
