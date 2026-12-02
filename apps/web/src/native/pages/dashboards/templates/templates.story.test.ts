// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { ENGINEER, METRICS, TEMPLATES, TEMPLATES_NOW } from "../templates-states"
import { READER } from "../list-states"
import { templatesFixtureProps } from "./fixtures"
import { TemplatesPageNoDeps } from "./TemplatesPage"
import {
	AwaitCreatedDashboard,
	CreateFromTemplate,
	ReadTemplatesClock,
	TemplatesMessage as Msg,
	WaitParameterDebounce,
	WaitPreviewDelay,
} from "./messages"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The gallery entered on `template` with its clock read, grants and catalogue answered. */
const entered = (template?: string, grants: ReadonlyArray<Policy.Permission> = ENGINEER) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			TemplatesPageNoDeps,
			templatesFixtureProps("org_story", template === undefined ? {} : { template }),
		)
		s.expectExact(ReadTemplatesClock).resolve(ReadTemplatesClock, Msg.ReadClock({ nowMs: TEMPLATES_NOW }))
		s.loaded("grants", grants)
		s.loaded("metrics", METRICS)
		s.keepPending("themeColors").keepPending("chartRuntime")
		s.loaded("templates", TEMPLATES)
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const previewArgs = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "preview"))?.args

/** The selection's arming delay elapsed. */
const armed = (s: Scene) => {
	s.expectExact(WaitPreviewDelay)
	s.resolve(WaitPreviewDelay, Msg.ElapsedPreviewDelay({ generation: s.model.previewGeneration }))
	return s
}

describe("dashboard templates", () => {
	it("a selection the catalogue resolves arms the preview once its delay elapses", () =>
		run(
			Effect.gen(function* () {
				const s = armed(yield* entered("service-health"))
				assert.isTrue(s.model.isPreviewArmed)
				expect(previewArgs(s)).toEqual({
					orgId: "org_story",
					templateId: "service-health",
					parameters: {},
				})
				s.keepPending("preview")
			}),
		))

	it("picking another template drops the previous parameters and starts a new delay", () =>
		run(
			Effect.gen(function* () {
				const s = armed(yield* entered("gcp"))
				s.send(Msg.ChangedParameter({ key: "project", value: "acme" }))
				s.resolve(
					WaitParameterDebounce,
					Msg.ElapsedParameterDebounce({ generation: s.model.previewGeneration }),
				)
				assert.isNotNull(s.model.previewArgs)
				s.keepPending("preview").send(Msg.ReadSelection({ templateId: "service-health" }))
				assert.deepStrictEqual(s.model.parameters, {})
				assert.isNull(s.model.previewArgs)
				s.expectExact(WaitPreviewDelay).resolve(
					WaitPreviewDelay,
					Msg.ElapsedPreviewDelay({ generation: 0 }),
				)
			}),
		))

	it("no preview is asked while a required parameter is empty; only the settled, trimmed value asks", () =>
		run(
			Effect.gen(function* () {
				const s = armed(yield* entered("gcp"))
				assert.isNull(s.model.previewArgs)
				s.send(Msg.ChangedParameter({ key: "project", value: "acm" }))
				const stale = s.model.previewGeneration
				s.keepPending(WaitParameterDebounce).send(
					Msg.ChangedParameter({ key: "project", value: "acme " }),
				)
				s.expectExact(WaitParameterDebounce, WaitParameterDebounce)
				// The first keystroke's debounce is stale: it asks nothing.
				s.resolve(WaitParameterDebounce, Msg.ElapsedParameterDebounce({ generation: stale }))
				assert.isNull(s.model.previewArgs)
				s.resolve(
					WaitParameterDebounce,
					Msg.ElapsedParameterDebounce({ generation: s.model.previewGeneration }),
				)
				expect(s.model.previewArgs).toEqual({ templateId: "gcp", parameters: { project: "acme" } })
				// Clearing a required value drops the shown preview at once, before the debounce.
				s.keepPending("preview").send(Msg.ChangedParameter({ key: "project", value: " " }))
				assert.isNull(s.model.previewArgs)
				s.resolve(WaitParameterDebounce, Msg.ElapsedParameterDebounce({ generation: 0 }))
			}),
		))

	it("create sends only filled, trimmed parameters, ignores a second click and opens the new board", () =>
		run(
			Effect.gen(function* () {
				const s = armed(yield* entered("gcp"))
				s.send(Msg.ChangedParameter({ key: "project", value: "  checkout " }))
				s.resolve(WaitParameterDebounce, Msg.ElapsedParameterDebounce({ generation: 0 }))
				s.send(Msg.ChangedParameter({ key: "region", value: "   " }))
				s.resolve(WaitParameterDebounce, Msg.ElapsedParameterDebounce({ generation: 0 }))
				s.send(Msg.ClickedCreate({ templateId: "gcp" })).expectExact(CreateFromTemplate)
				expect(s.pending[0]?.command.args).toEqual({
					templateId: "gcp",
					parameters: { project: "checkout" },
				})
				s.keepPending(CreateFromTemplate).send(Msg.ClickedCreate({ templateId: "gcp" }))
				s.expectExact(CreateFromTemplate)
				s.resolve(
					CreateFromTemplate,
					Msg.SucceededCreate({ id: "dash_new", name: "Google Cloud", txid: "1" }),
				)
				assert.isFalse(s.model.isCreating)
				s.expectExact(Navigate, AwaitCreatedDashboard)
				expect(s.pending[0]?.command.args).toEqual({
					url: "/dashboards/dash_new",
					isReplace: false,
					toast: { type: "success", title: 'Dashboard "Google Cloud" created', description: "" },
				})
				s.resolve(Navigate, Component.noop).resolve(AwaitCreatedDashboard, Component.noop)
			}),
		))

	it("a failed create toasts and frees the button; a reader's create starts nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(Msg.ClickedCreate({ templateId: "blank" })).expectExact(CreateFromTemplate)
				const down = toLoadFailure(new Error("down"))
				s.resolve(CreateFromTemplate, Msg.FailedCreate({ failure: down }))
				assert.isFalse(s.model.isCreating)
				s.expectExact(ShowToast)
				expect(s.pending[0]?.command.args).toEqual({
					type: "error",
					title: down.title,
					description: down.message,
				})
				s.resolve(ShowToast, Component.noop)
				const reader = yield* entered(undefined, READER)
				reader.send(Msg.ClickedCreate({ templateId: "blank" })).expectNone()
			}),
		))

	it("dismissing the sheet clears the selection", () =>
		run(
			Effect.gen(function* () {
				const s = armed(yield* entered("service-health"))
				s.keepPending("preview").send(Msg.ClosedPanelSheet())
				assert.isFalse(s.model.isSheetOpen)
				s.expectExact(Navigate)
				expect(s.pending[0]?.command.args).toEqual({ url: "/dashboards/templates", isReplace: true })
				s.resolve(Navigate, Component.noop)
			}),
		))
})
