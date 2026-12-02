import { Array as Arr, Clock, Effect } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/repo-scan/model"
import * as RepoScan from "../../page/security/repo-scan/update"
import { view } from "../../page/security/repo-scan/view"
import { context, isLocalCommand } from "../security-lab/scenarios"
import { defineShellLab } from "../shell-lab"
import { Flags, isKind, isState, labInit, param } from "../security-lab/repo-scan-states"

export const lab = defineShellLab("Security repository scans", {
	Model,
	Message,
	Flags,
	flags: Effect.all({
		nowMs: Clock.currentTimeMillis,
		state: Effect.sync(() => {
			const state = param("state")
			return isState(state) ? state : "populated"
		}),
		kind: Effect.sync(() => {
			const kind = param("kind")
			return isKind(kind) ? kind : "secret"
		}),
	}),
	init: labInit,
	update: (model, message) => {
		const next = RepoScan.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-repo-scan-lab",
			model,
			view,
			viewInputs: { context: { ...context, hasSecurityPosture: model.isEnabled } },
			toParentMessage: (message) => message,
		}),
	currentPath: (model) => (model.kind === "secret" ? "/security/secrets" : "/security/iac"),
	breadcrumbs: (model) => breadcrumbsOf(model.kind === "secret" ? "secrets" : "iac"),
})
