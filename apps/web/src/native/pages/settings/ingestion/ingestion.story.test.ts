// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../../../../page/onboarding/quick-start-state"
import { ruleHref } from "../../../../page/settings/ingest-rule/hrefs"
import { Navigate, ShowToast } from "../../../app-requests"
import * as fx from "./fixture-ingestion"
import {
	ApplyRecommendation,
	DeleteMapping,
	IngestionTab,
	MoveIngestRules,
	RefreshIngestion,
	RollIngestKey,
	SaveQuickStartFramework,
	ToggleIngestRule,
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
