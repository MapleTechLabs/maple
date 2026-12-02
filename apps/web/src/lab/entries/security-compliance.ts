import { Array as Arr, Clock, Effect, Option } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/compliance/model"
import * as Compliance from "../../page/security/compliance/update"
import { view } from "../../page/security/compliance/view"
import { context, isLocalCommand } from "../security-lab/scenarios"
import { defineShellLab } from "../shell-lab"
import { Flags, isState, labInit } from "../security-lab/compliance-states"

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
	init: labInit,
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
