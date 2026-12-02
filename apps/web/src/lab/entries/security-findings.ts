import { Array as Arr, Clock, Effect, Option } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/findings/model"
import * as Findings from "../../page/security/findings/update"
import { view } from "../../page/security/findings/view"
import { context, isLocalCommand } from "../security-lab/scenarios"
import { defineShellLab } from "../shell-lab"
import { Flags, isState, labInit } from "../security-lab/findings-states"

export const lab = defineShellLab("Security findings", {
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
	init: labInit,
	update: (model, message) => {
		const next = Findings.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-findings-lab",
			model,
			view,
			viewInputs: { context },
			toParentMessage: (message) => message,
		}),
	currentPath: "/security/findings",
	breadcrumbs: breadcrumbsOf("findings"),
})
