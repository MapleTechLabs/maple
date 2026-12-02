// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form in an HtmlScene on fixture reads, for its scene tests. */
import type { V2OnCallOverride, V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Predicate, type Scope } from "effect"
import { ORG } from "../../../../page/kit/alert-test-rows"
import {
	memberId,
	ONCALL_NOW,
	oncallMembers,
	schedulePublicId,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { emptyForm, type Form } from "../../../../page/alerts/shared/schedule-draft"
import { ENTRY_MODEL, type ScheduleFormModel } from "./def"
import { addParticipant } from "./edit"
import { scheduleFormFixtureProps } from "./fixtures"
import { ScheduleFormPageNoDeps } from "./ScheduleFormPage"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const ZONES = ["UTC", "Europe/Berlin", "America/New_York"]
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const text = (value: string) => Locator.text(value)
export const memberNameOf = (index: number) => oncallMembers[index]?.name ?? ""

/** A new schedule as the form opens it: Berlin, the fixture clock, one layer. */
export const NEW_FORM = emptyForm("Europe/Berlin", ONCALL_NOW)

/** `form` with members `indexes` added to layer `key`, in that order. */
export const withPeople = (form: Form, key: string, ...indexes: ReadonlyArray<number>): Form =>
	Arr.reduce(indexes, form, (current, index) => addParticipant(current, key, memberId(index)))

export type Given = Readonly<{
	grants?: ReadonlyArray<Policy.Permission>
	form?: Form
	model?: Partial<ScheduleFormModel>
	existing?: V2OnCallSchedule | LoadFailure
	/** The edited schedule's overrides; absent stays loading. */
	overrides?: ReadonlyArray<V2OnCallOverride> | LoadFailure
	zones?: ReadonlyArray<string>
}>

const isFailure = (
	value: V2OnCallSchedule | ReadonlyArray<V2OnCallOverride> | LoadFailure,
): value is LoadFailure => Predicate.hasProperty(value, "recovery")

/** The form on a session holding `grants`, its clock read and the org's members synced. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const grants = options.grants ?? ENGINEER
		const isEdit = options.existing !== undefined
		const s = yield* HtmlScene.make(
			ScheduleFormPageNoDeps,
			scheduleFormFixtureProps(ORG, isEdit ? { scheduleId: schedulePublicId(1) } : {}, { grants }),
		)
		const model = {
			...ENTRY_MODEL,
			nowMs: ONCALL_NOW,
			openedAtMs: ONCALL_NOW,
			form: options.form ?? null,
			...options.model,
		}
		const base = { grants, members: oncallMembers, zone: "Europe/Berlin", zones: options.zones ?? ZONES }
		const existing = options.existing
		const overrides = options.overrides
		if (existing === undefined || isFailure(existing)) s.given(model, base)
		else if (overrides === undefined || isFailure(overrides)) s.given(model, { ...base, existing })
		else s.given(model, { ...base, existing, overrides })
		if (existing !== undefined && isFailure(existing)) s.loadFailed("existing", existing)
		if (existing !== undefined && overrides === undefined) s.keepPending("overrides")
		if (overrides !== undefined && isFailure(overrides)) s.loadFailed("overrides", overrides)
		return s
	})
