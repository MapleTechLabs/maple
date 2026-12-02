import { Array as Arr, Clock, Effect, Option } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/devices/model"
import * as Devices from "../../page/security/devices/update"
import { view } from "../../page/security/devices/view"
import { context, isLocalCommand } from "../security-lab/scenarios"
import { defineShellLab } from "../shell-lab"
import { Flags, isState, labInit } from "../security-lab/devices-states"

export const lab = defineShellLab("Security devices", {
	Model,
	Message,
	Flags,
	flags: Effect.all({
		nowMs: Clock.currentTimeMillis,
		state: Effect.sync(() => {
			const state = Option.getOrNull(
				Option.fromNullishOr(new URLSearchParams(window.location.search).get("state")),
			)
			return isState(state) ? state : "premium"
		}),
	}),
	init: labInit,
	update: (model, message) => {
		const next = Devices.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-devices-lab",
			model,
			view,
			viewInputs: { context },
			toParentMessage: (message) => message,
		}),
	currentPath: "/security/devices",
	breadcrumbs: breadcrumbsOf("devices"),
})
