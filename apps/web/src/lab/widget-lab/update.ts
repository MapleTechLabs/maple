import { Option, Array as Arr } from "effect"
import { Command, Update } from "foldkit"
import type { Resources } from "../../platform/resources"
import * as CopyButton from "@maple/views/ui/copy-button"
import { foldLabShell, initLabShell, type LabShellFlags } from "../app-shell"
import { foldLabToasts, initLabToasts } from "../toasts"
import { Message, type Model } from "./model"

type Return = Update.Return<Model, Message, Resources>

export const init = (flags: LabShellFlags): Return => {
	const shell = initLabShell(flags)
	return {
		model: {
			shell: shell.model,
			toasts: initLabToasts(),
			copies: {},
			orgId: Option.getOrNull(flags.maybeOrgId),
		},
		commands: Arr.map(
			shell.commands ?? [],
			Command.mapMessage((message) => Message.GotShellMessage({ message })),
		),
	}
}

const foldShell = foldLabShell<Model, Message>((message) => Message.GotShellMessage({ message }))
const foldToasts = foldLabToasts<Model, Message>((message) => Message.GotToastMessage({ message }))

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotShellMessage: ({ message: inner }) => foldShell(model, inner),
		GotToastMessage: ({ message: inner }) => foldToasts(model, inner),
		GotCopyMessage: ({ slot, message: inner }) => {
			const next = CopyButton.update(model.copies[slot] ?? CopyButton.init(), inner)
			return {
				model: { ...model, copies: { ...model.copies, [slot]: next.model } },
				commands: Command.mapMessages(next.commands ?? [], (m) =>
					Message.GotCopyMessage({ slot, message: m }),
				),
			}
		},
		UpdatedDashboards: () => ({ model }),
	})
