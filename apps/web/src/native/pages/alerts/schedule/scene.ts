// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule page in an HtmlScene on fixture reads, for its scene tests. */
import type { V2OnCallOverride, V2OnCallSchedule } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import {
	checkoutOverrides,
	checkoutSchedule,
	checkoutShifts,
	ONCALL_NOW,
	oncallMembers,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import type { OrgMember } from "../../../../page/alerts/shared/org-members"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { ENTRY_MODEL, readRangeOf, type ScheduleModel } from "./def"
import { scheduleFixtureProps } from "./fixtures"
import { SchedulePageNoDeps } from "./SchedulePage"
import { ENGINEER } from "./states"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const inside = Locator.inside
export const dialog = HtmlLocator.role("dialog")
export const alertDialog = HtmlLocator.role("alertdialog")

export type Given = Readonly<{
	nowMs?: number
	schedule?: V2OnCallSchedule | LoadFailure | null
	overrides?: ReadonlyArray<V2OnCallOverride> | LoadFailure | null
	/** `ok`: the checkout shifts over the range the seeded Model reads; `null` keeps them loading. */
	shifts?: "ok" | LoadFailure | null
	members?: ReadonlyArray<OrgMember> | "failed" | null
	grants?: ReadonlyArray<Policy.Permission>
	/** No session (self-hosted): every permission, and no grants read. */
	isSelfHosted?: boolean
	/** The URL's raw id, for one that is not a schedule's. */
	rawScheduleId?: string
	model?: Partial<ScheduleModel>
}>

const isFailure = (
	value: V2OnCallSchedule | ReadonlyArray<V2OnCallOverride> | LoadFailure,
): value is LoadFailure => "recovery" in value

/** The page on a session holding `grants`, the clock read and its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const nowMs = options.nowMs ?? ONCALL_NOW
		const schedule = options.schedule === undefined ? checkoutSchedule(nowMs) : options.schedule
		const overrides = options.overrides === undefined ? checkoutOverrides(nowMs) : options.overrides
		const members = options.members === undefined ? oncallMembers : options.members
		const shifts = options.shifts === undefined ? "ok" : options.shifts
		const model: ScheduleModel = { ...ENTRY_MODEL, nowMs, ...options.model }
		const props = scheduleFixtureProps(
			ORG,
			options.rawScheduleId === undefined ? {} : { rawScheduleId: options.rawScheduleId },
		)
		const s = yield* HtmlScene.make(
			SchedulePageNoDeps,
			options.isSelfHosted === true
				? { ...props, context: { ...props.context, requiresSession: false } }
				: props,
		)
		s.given(model, options.isSelfHosted === true ? {} : { grants: options.grants ?? ENGINEER })
		const pending: Array<"schedule" | "overrides" | "members" | "shifts"> = []
		if (schedule === null) pending.push("schedule")
		else if (isFailure(schedule)) s.loadFailed("schedule", schedule)
		else s.loaded("schedule", schedule)
		if (overrides === null) pending.push("overrides")
		else if (isFailure(overrides)) s.loadFailed("overrides", overrides)
		else s.loaded("overrides", overrides)
		if (members === null) pending.push("members")
		else if (members === "failed") s.loadFailed("members", "Clerk is down")
		else s.loaded("members", members)
		const range = schedule === null || isFailure(schedule) ? null : readRangeOf(model, schedule)
		if (shifts === null || range === null) pending.push("shifts")
		else if (shifts === "ok") s.loaded("shifts", checkoutShifts(nowMs, range.fromMs, range.toMs))
		else s.loadFailed("shifts", shifts)
		// A disabled query (no schedule id, no schedule yet) has nothing to keep.
		const enabled = (name: string) =>
			Arr.some(s.queryInfo, (info) => info.name === name && info.args !== undefined)
		Arr.forEach(Arr.filter(pending, enabled), (name) => {
			s.keepPending(name)
		})
		return s
	})
