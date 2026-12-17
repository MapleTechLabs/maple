// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Ref, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../../onboarding/model/quick-start-state"
import { ruleHref } from "../ingest-rule/hrefs"
import { Navigate, ShowToast } from "../../../app-requests"
import * as fx from "./fixture-ingestion"
import {
	ApplyRecommendation,
	DeleteIngestRule,
	DeleteMapping,
	IngestionTab,
	type IngestPollPhase,
	ingestPollTicks,
	MoveIngestRules,
	RefreshIngestion,
	RollIngestKey,
	SaveQuickStartFramework,
	ToggleIngestRule,
	ToggleMapping,
	TriageRecommendation,
} from "./IngestionTab"
import {
	MappingDialog,
	MappingDialogEvents,
	MappingDialogMessage,
	SaveAttributeMapping,
} from "./MappingDialog"
import { IngestionTabMessage as Msg } from "./model"
import { moved } from "./rules"
import { isCovered } from "./view-rules"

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
const SECOND = RULES[1]

describe("Ingestion tab", () => {
	it("a regenerate asks first, holds the dialog while it runs, then reads the keys again", () =>
		run(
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
		))

	it("applying a rename creates its mapping once, then reads recommendations and mappings again", () =>
		run(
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
		))

	it("a failed dismiss frees the row and names what failed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				const id = fx.renameRecommendation().id
				s.send(Msg.ClickedDismissRecommendation({ id })).expectExact(TriageRecommendation)
				s.resolve(
					TriageRecommendation,
					Msg.FailedRecommendationAction({ id, action: "dismiss", error: "down" }),
				)
				expect(s.model.pendingRecommendations).toEqual([])
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Couldn't dismiss recommendation" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a picked framework shows at once and is stored with the org's quick start", () =>
		run(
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
		))

	it("a row's edit opens the dialog on that mapping; each opening starts afresh", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				const mapping = fx.attributeMapping()
				s.send(Msg.ClickedAddMapping())
				expect(s.model.mappingDialog).toEqual({ opening: 1, editing: null })
				s.send(Msg.ClosedMappingDialog())
				s.send(Msg.PickedMappingAction({ id: mapping.id, value: "edit" }))
				expect(s.model.mappingDialog).toEqual({ opening: 2, editing: mapping })
				expect(s.model.isMappingOpen).toBe(true)
			}),
		))

	it("a deleted mapping closes its dialog, reads the lists again and toasts", () =>
		run(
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
		))

	it("moving a rule writes the whole new order once; a second move waits", () =>
		run(
			Effect.gen(function* () {
				if (FIRST === undefined || SECOND === undefined) return
				const s = yield* loaded()
				s.send(Msg.PickedRuleAction({ id: FIRST.id, value: "down" })).expectExact(MoveIngestRules)
				expect(argsOf(s)).toEqual({ ids: [SECOND.id, FIRST.id] })
				s.keepPending(MoveIngestRules)
				s.send(Msg.PickedRuleAction({ id: SECOND.id, value: "up" }))
				expect(s.pending).toHaveLength(1)
				s.resolve(MoveIngestRules, Msg.FailedMoveRules({ error: "down" }))
				expect(s.model.isMovingRules).toBe(false)
				expect(argsOf(s)).toEqual({ reads: ["rules"] })
				s.resolve(RefreshIngestion, Component.noop)
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Couldn't reorder ingest rules" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a rule's edit opens the rule editor", () =>
		run(
			Effect.gen(function* () {
				if (FIRST === undefined) return
				const s = yield* loaded()
				s.send(Msg.PickedRuleAction({ id: FIRST.id, value: "edit" })).expectExact(Navigate)
				expect(argsOf(s)).toEqual({ url: ruleHref(FIRST.id), isReplace: false })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a rule toggle in flight ignores a second click, and a failure toasts", () =>
		run(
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
		))

	it("the poll reads the connection check again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.TickedPoll()).expectExact(RefreshIngestion)
				expect(argsOf(s)).toEqual({ reads: ["overview"] })
				s.resolve(RefreshIngestion, Component.noop)
			}),
		))

	it("the poll waits on the first own service, then follows the live rate", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.loaded("overview", [{ serviceName: "demo-frontend", spanCount: 40 }])
				expect(s.subscriptions).toEqual(['ingestPoll:"waiting"'])
				s.loaded("overview", fx.overviewRows())
				expect(s.subscriptions).toEqual(['ingestPoll:"receiving"'])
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

	it("moving past either end of the list changes nothing", () => {
		expect(moved(RULES, FIRST?.id ?? "", -1)).toEqual([])
		expect(moved(RULES, SECOND?.id ?? "", 1)).toEqual([])
		expect(moved(RULES, "missing", 1)).toEqual([])
	})

	it("an enabled drop rule with the suggestion's exact conditions hides it; a disabled one does not", () => {
		const suggestion = fx.ingestRuleSuggestions().data[0]
		if (suggestion === undefined || FIRST === undefined) return
		const covering = {
			...FIRST,
			conditions: [
				{ field: "severity" as const, op: "lt" as const, value: "info" },
				{ field: "service_name" as const, op: "eq" as const, value: "payments" },
			],
		}
		expect(isCovered([covering], suggestion)).toBe(true)
		expect(isCovered([{ ...covering, enabled: false }], suggestion)).toBe(false)
		expect(isCovered([FIRST], suggestion)).toBe(false)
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

	it("an edit starts from the mapping and saves to it; a failed save stays open and toasts", () =>
		run(
			Effect.gen(function* () {
				const mapping = fx.attributeMapping()
				const s = yield* Story.make(MappingDialog, dialogProps(mapping))
				s.keepPending("spanKeys")
				s.keepPending("resourceKeys")
				expect(s.model.sourceKey).toBe(mapping.source_key)
				s.send(MappingDialogMessage.ClickedSave()).expectExact(SaveAttributeMapping)
				expect(argsOf(s)).toMatchObject({ editingId: mapping.id })
				s.keepPending(SaveAttributeMapping)
				// Escape while the save runs keeps the dialog up.
				s.send(MappingDialogMessage.ClosedDialog())
				s.resolve(
					SaveAttributeMapping,
					MappingDialogMessage.FailedSave({ isCreate: false, error: "down" }),
				)
				expect(s.model.isSaving).toBe(false)
				expect(argsOf(s)).toMatchObject({ title: "Couldn't update attribute mapping" })
				s.resolve(ShowToast, Component.noop)
			}),
		))
})

describe("Ingestion tab, from the Foldkit scene tests", () => {
	it("a failed regenerate closes the dialog with an error toast", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedRegenerateKey({ kind: "private" }))
				expect(s.model.isRollOpen).toBe(true)
				s.send(Msg.ClickedConfirmRoll()).expectExact(RollIngestKey)
				s.resolve(RollIngestKey, Msg.FailedRoll({ error: "The API is down" }))
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Couldn't regenerate the key" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isRollOpen).toBe(false)
			}),
		))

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

	it("a toggle flips the mapping once until its answer lands", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				const mapping = fx.attributeMapping()
				s.send(Msg.ToggledMapping({ id: mapping.id })).expectExact(ToggleMapping)
				expect(argsOf(s)).toEqual({ id: mapping.id, isEnabled: !mapping.enabled })
				s.keepPending(ToggleMapping).send(Msg.ToggledMapping({ id: mapping.id }))
				expect(s.pending).toHaveLength(1)
				s.resolve(ToggleMapping, Msg.ToggledMappingDone({ id: mapping.id }))
				s.resolve(RefreshIngestion, Component.noop)
				expect(s.model.pendingMappings).toEqual([])
			}),
		))

	it("delete asks first, then removes the rule and says so", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				if (FIRST === undefined) return yield* Effect.die("no fixture rule")
				s.send(Msg.PickedRuleAction({ id: FIRST.id, value: "delete" })).expectNone()
				expect(s.model.isRuleDeleteOpen).toBe(true)
				s.send(Msg.ClickedConfirmRuleDelete()).expectExact(DeleteIngestRule)
				expect(argsOf(s)).toEqual({ id: FIRST.id })
				s.resolve(DeleteIngestRule, Msg.DeletedRule())
				expect(s.model.isRuleDeleteOpen).toBe(false)
				s.resolve(RefreshIngestion, Component.noop)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Ingest rule deleted" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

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

	it("with no rules, the templates link to a prefilled editor", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(IngestionTab, props())
					s.loaded("overview", fx.overviewRows())
					s.loaded("keys", fx.ingestKeys())
					s.loaded("recommendations", [])
					s.loaded("mappings", [])
					s.loaded("rules", [])
					s.loaded("stats", fx.ingestRuleStats())
					s.loaded("suggestions", fx.ingestRuleSuggestions(0))
					s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
					s.expect(HtmlLocator.role("link", { name: "Drop debug logs" })).toHaveAttribute(
						"href",
						"/settings/ingestion/rules/new?template=drop-debug-logs",
					)
					s.expect(
						HtmlLocator.role("link", { name: "Redact emails and card numbers" }),
					).toHaveAttribute("href", "/settings/ingestion/rules/new?template=redact-pii")
				}),
			),
		).resolves.toBeUndefined()
	})
})
