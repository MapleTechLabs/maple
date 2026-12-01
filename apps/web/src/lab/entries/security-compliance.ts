import {
	CompliancePersistenceError,
	ComplianceDisabledError,
	IntegrationsForbiddenError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/compliance/model"
import * as Compliance from "../../page/security/compliance/update"
import { view } from "../../page/security/compliance/view"
import { AppRoute } from "../../route"
import { context, isLocalCommand } from "../security-lab/scenarios"
import {
	cisEarlierVersionsPage,
	nothingConnectedControls,
	nothingConnectedSummary,
	partialControlsPage,
	populatedControlsPage,
	populatedSummary,
} from "../security-compliance-fixture"
import { defineShellLab } from "../shell-lab"

// `/lab/security-compliance?state=<state>`: Compliance in each state over fixtures, in the real
// shell. API Commands are dropped, so nothing leaves the browser.

const STATES = [
	"populated",
	"partial",
	"cis-earlier-versions",
	"nothing-connected",
	"disabled",
	"forbidden",
	"error",
	"loading",
] as const
const State = Schema.Literals(STATES)
type State = typeof State.Type
const isState = Schema.is(State)

const failure = (state: "disabled" | "forbidden" | "error") => {
	switch (state) {
		case "disabled":
			return toLoadFailure(new ComplianceDisabledError({ message: "Compliance is not enabled." }))
		case "forbidden":
			return toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" }))
		case "error":
			return toLoadFailure(new CompliancePersistenceError({ message: "Database unavailable" }))
	}
}

const resultsOf = (state: State, nowMs: number) => {
	switch (state) {
		case "populated":
			return {
				summary: Result.succeed(populatedSummary(nowMs)),
				controls: Result.succeed(populatedControlsPage(nowMs)),
			}
		case "partial":
			return {
				summary: Result.succeed(populatedSummary(nowMs)),
				controls: Result.succeed(partialControlsPage(nowMs)),
			}
		case "cis-earlier-versions":
			return {
				summary: Result.succeed(populatedSummary(nowMs)),
				controls: Result.succeed(cisEarlierVersionsPage(nowMs)),
			}
		case "nothing-connected":
			return {
				summary: Result.succeed(nothingConnectedSummary(nowMs)),
				controls: Result.succeed(nothingConnectedControls(nowMs)),
			}
		case "disabled":
		case "forbidden":
		case "error":
			return { summary: Result.fail(failure(state)), controls: Result.fail(failure(state)) }
		case "loading":
			return null
	}
}

const Flags = Schema.Struct({ nowMs: Schema.Finite, state: State })

export const lab = defineShellLab("Security compliance", {
	Model,
	Message,
	Flags,
	flags: Effect.all({
		nowMs: Clock.currentTimeMillis,
		state: Effect.sync(() => {
			const state = Option.getOrNull(
				Option.fromNullishOr(new URLSearchParams(window.location.search).get("state")),
			)
			return isState(state) ? state : "populated"
		}),
	}),
	init: ({ nowMs, state }) => {
		const started = Compliance.init(AppRoute.SecurityCompliance({ search: {} }), context)
		const results = resultsOf(state, nowMs)
		const model =
			results === null
				? started.model
				: Arr.reduce(
						[
							(current: Model) =>
								Message.CompletedFetchSummary({
									key: current.summary.key ?? "",
									result: results.summary,
								}),
							(current: Model) =>
								Message.CompletedFetchControls({
									key: current.controls.key ?? "",
									result: results.controls,
								}),
						],
						started.model,
						(current, toMessage) => Compliance.update(current, toMessage(current), context).model,
					)
		return { model, commands: Arr.filter(started.commands ?? [], isLocalCommand) }
	},
	update: (model, message) => {
		const next = Compliance.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-compliance-lab",
			model,
			view,
			viewInputs: { context },
			toParentMessage: (message) => message,
		}),
	currentPath: "/security/compliance",
	breadcrumbs: breadcrumbsOf("compliance"),
})
