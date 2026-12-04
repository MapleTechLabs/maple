// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule editor in an HtmlScene on fixture reads, for its behaviour tests. */
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { encodeJson } from "@maple/views/data/request-key"
import { definedFields } from "@maple/views/parity/render"
import { Array as Arr, Effect, type Scope } from "effect"
import { expect } from "vitest"
import { destinationRow, ORG, ruleId, ruleRow } from "../../../model/kit/alert-test-rows"
import { fixtureWindow, ruleEditorFixtureProps, ruleEditorSeed } from "./fixtures"
import { previewOf } from "./fixture-wire"
import { FocusById } from "./messages"
import type { RuleEditorModel } from "./model"
import { RuleEditorPageNoDeps } from "./RuleEditorPage"
import type { EditorAnswers } from "./states"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { toEpochMs } from "@maple/ui/lib/time-format"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

/** A new rule from the slow p95 template, with the org's lists synced. */
export const TEMPLATED: EditorAnswers = {
	search: { template: "slow_p95" },
	rules: [ruleRow(2, { name: "Payment p95 latency" })],
	destinations: [destinationRow()],
	connectors: [],
	chains: [],
	preview: { failed: null },
}

/** Editing rule 2, with the org's lists synced. */
export const EDITING: EditorAnswers = { ...TEMPLATED, search: { ruleId: ruleId(2) } }

const windowMs = {
	min: toEpochMs(normalizeTimestampInput(fixtureWindow.startTime)),
	max: toEpochMs(normalizeTimestampInput(fixtureWindow.endTime)),
}

const queriesOf = (answers: EditorAnswers) => {
	const preview = answers.preview
	return definedFields({
		grants: answers.grants ?? Policy.allPermissions,
		rules:
			answers.isRulesLoadFailed === true
				? { _tag: "Unavailable" as const }
				: answers.rules === undefined
					? undefined
					: { _tag: "Rows" as const, rows: answers.rules },
		destinations: answers.destinations,
		connectors: answers.connectors,
		chains: answers.chains ?? undefined,
		flows: answers.flows ?? undefined,
		preview:
			preview !== undefined && "ok" in preview
				? preview.ok === "series"
					? previewOf(windowMs)
					: preview.ok
				: undefined,
	})
}

type QueryName = (typeof EVERY_QUERY)[number]
const isQueryName = (name: string): name is QueryName => Arr.some(EVERY_QUERY, (query) => query === name)

/** What keeping needs of a Scene or a Story. */
type Keeper = Readonly<{
	queryInfo: ReadonlyArray<Readonly<{ name: string; args: unknown }>>
	keepPending: (name: QueryName) => void
}>

const isEnabled = (s: Pick<Keeper, "queryInfo">, name: string) =>
	Arr.some(s.queryInfo, (info) => info.name === name && info.args !== undefined)

/** The reads that failed for `answers`, while the page asks for them. */
const failedOf = (s: Pick<Keeper, "queryInfo">, answers: EditorAnswers) => ({
	chains: answers.chains === null,
	flows: answers.flows === null && isEnabled(s, "flows"),
	preview:
		answers.preview !== undefined && "failed" in answers.preview && isEnabled(s, "preview")
			? answers.preview.failed
			: undefined,
})

/** The editor seeded from `answers` (and `model` over it), its reads answered as they say. */
export const given = (answers: EditorAnswers, model: Partial<RuleEditorModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RuleEditorPageNoDeps, ruleEditorFixtureProps(ORG, answers))
		const queries = queriesOf(answers)
		s.given({ ...ruleEditorSeed(answers), ...model }, queries)
		const failed = failedOf(s, answers)
		if (failed.chains) s.loadFailed("chains", toLoadFailure(new globalThis.Error("down")))
		if (failed.flows) s.loadFailed("flows", toLoadFailure(new globalThis.Error("down")))
		if (failed.preview !== undefined) s.loadFailed("preview", { message: failed.preview })
		keep(s, [
			...Arr.filter(EVERY_QUERY, (name) => name in queries),
			...(failed.chains ? ["chains"] : []),
			...(failed.flows ? ["flows"] : []),
			...(failed.preview === undefined ? [] : ["preview"]),
		])
		return s
	})

/** The same, as a Story: the Model and the requests, no DOM. */
export const story = (answers: EditorAnswers, model: Partial<RuleEditorModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RuleEditorPageNoDeps, ruleEditorFixtureProps(ORG, answers))
		const queries = queriesOf(answers)
		s.given({ ...ruleEditorSeed(answers), ...model }, queries)
		const failed = failedOf(s, answers)
		if (failed.chains) s.loadFailed("chains", toLoadFailure(new globalThis.Error("down")))
		if (failed.flows) s.loadFailed("flows", toLoadFailure(new globalThis.Error("down")))
		if (failed.preview !== undefined) s.loadFailed("preview", { message: failed.preview })
		keep(s, [
			...Arr.filter(EVERY_QUERY, (name) => name in queries),
			...(failed.chains ? ["chains"] : []),
			...(failed.flows ? ["flows"] : []),
			...(failed.preview === undefined ? [] : ["preview"]),
		])
		return s
	})

export type StoryS = Effect.Success<ReturnType<typeof story>>

/** Every read the page makes. */
export const EVERY_QUERY = [
	"rules",
	"states",
	"incidents",
	"destinations",
	"dashboard",
	"grants",
	"connectors",
	"chains",
	"flows",
	"lookups",
	"metricOptions",
	"metricKeys",
	"preview",
	"savedPreview",
	"chartRuntime",
	"themeColors",
] as const

export type S = Effect.Success<ReturnType<typeof given>>

/** The reads the scene did not answer: each stays pending while the page asks for it. */
export const keep = (s: Keeper, answered: ReadonlyArray<string>) =>
	Arr.forEach(s.queryInfo, (info) => {
		if (info.args !== undefined && !answered.includes(info.name) && isQueryName(info.name))
			s.keepPending(info.name)
	})

const argsOf = (s: Pick<Keeper, "queryInfo">, name: string): string =>
	encodeJson(
		Arr.findFirst(s.queryInfo, (info) => info.name === name).pipe((found) =>
			found._tag === "Some" ? (found.value.args ?? null) : null,
		),
	)

/**
 * A step that may change what the draft evaluates: a preview it newly asks for (the draft's, or the
 * saved rule's replay) stays pending.
 */
export const edited = (s: Keeper, step: () => void) => {
	const before = { preview: argsOf(s, "preview"), savedPreview: argsOf(s, "savedPreview") }
	step()
	Arr.forEach(["preview", "savedPreview"] as const, (name) => {
		const after = argsOf(s, name)
		const seen = SEEN.get(s) ?? new Set<string>()
		// Args the scene answered, or already kept, have a result or a pending read of their own.
		if (after !== before[name] && after !== "null" && !seen.has(`${name}:${after}`)) s.keepPending(name)
		SEEN.set(s, seen.add(`${name}:${after}`).add(`${name}:${before[name]}`))
	})
}

const SEEN = new WeakMap<object, Set<string>>()

/** The focus move the last step asked for, answered so the scene goes on. */
export const focused = (s: S, id: string) => {
	s.expectExact(FocusById)
	expect(s.pending[0]?.command.args).toEqual({ id })
	s.resolve(FocusById, Component.noop)
}
