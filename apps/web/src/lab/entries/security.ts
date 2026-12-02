import { Clock, Effect, Option, Schema, Array as Arr } from "effect"
import { Command } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as DependenciesPage from "../../page/security/dependencies/model"
import * as DependenciesUpdate from "../../page/security/dependencies/update"
import { view as dependenciesView } from "../../page/security/dependencies/view"
import { breadcrumbsOf as tabsCrumbs } from "../../page/security/kit/layout"
import * as TelemetryPage from "../../page/security/telemetry/model"
import * as TelemetryUpdate from "../../page/security/telemetry/update"
import { view as telemetryView } from "../../page/security/telemetry/view"
import { build, context, isLocalCommand, Scenario } from "../security-lab/scenarios"
import { defineShellLab } from "../shell-lab"

// `/lab/security?state=<scenario>`: every Security Center page and state over fixtures, in the
// real shell. API Commands are dropped, so nothing leaves the browser.

const Model = Schema.Struct({
	scenario: Scenario,
	telemetry: Schema.NullOr(TelemetryPage.Model),
	dependencies: Schema.NullOr(DependenciesPage.Model),
})
type Model = typeof Model.Type

const Message = defineMessageUnion({
	GotTelemetryMessage: { message: TelemetryPage.Message },
	GotDependenciesMessage: { message: DependenciesPage.Message },
})
type Message = typeof Message.Type

const Flags = Schema.Struct({ nowMs: Schema.Finite, scenario: Scenario })

const isScenario = Schema.is(Scenario)

const flags = Effect.all({
	nowMs: Clock.currentTimeMillis,
	scenario: Effect.sync(() => {
		const state = Option.getOrNull(
			Option.fromNullishOr(new URLSearchParams(window.location.search).get("state")),
		)
		return isScenario(state) ? state : "exposure"
	}),
})

const init = (input: typeof Flags.Type) => {
	const built = build(input.scenario, input.nowMs)
	const empty: Model = {
		scenario: input.scenario,
		telemetry: null,
		dependencies: null,
	}
	switch (built._tag) {
		case "Telemetry":
			return {
				model: { ...empty, telemetry: built.step.model },
				commands: Command.mapMessages(built.step.commands, (message) =>
					Message.GotTelemetryMessage({ message }),
				),
			}
		case "Dependencies":
			return {
				model: { ...empty, dependencies: built.step.model },
				commands: Command.mapMessages(built.step.commands, (message) =>
					Message.GotDependenciesMessage({ message }),
				),
			}
	}
}

const update = (model: Model, message: Message) =>
	Message.match(message, {
		GotTelemetryMessage: ({ message: inner }) => {
			if (model.telemetry === null) return { model }
			const next = TelemetryUpdate.update(model.telemetry, inner, context)
			return {
				model: { ...model, telemetry: next.model },
				commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) =>
					Message.GotTelemetryMessage({ message: child }),
				),
			}
		},
		GotDependenciesMessage: ({ message: inner }) => {
			if (model.dependencies === null) return { model }
			const next = DependenciesUpdate.update(model.dependencies, inner, context)
			return {
				model: { ...model, dependencies: next.model },
				commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) =>
					Message.GotDependenciesMessage({ message: child }),
				),
			}
		},
	})

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	model.telemetry !== null
		? h.submodel({
				slotId: "security-lab-telemetry",
				model: model.telemetry,
				view: telemetryView,
				viewInputs: { context },
				toParentMessage: (message) => Message.GotTelemetryMessage({ message }),
			})
		: model.dependencies !== null
			? h.submodel({
					slotId: "security-lab-dependencies",
					model: model.dependencies,
					view: dependenciesView,
					viewInputs: { context },
					toParentMessage: (message) => Message.GotDependenciesMessage({ message }),
				})
			: h.empty

export const lab = defineShellLab("Security Center", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath: "/security/code",
	breadcrumbs: (model: Model) =>
		model.telemetry !== null
			? tabsCrumbs(model.telemetry.tab)
			: model.dependencies !== null
				? tabsCrumbs("dependencies")
				: [],
})
