/** The connect step's prompt for someone moving from other tools: a click asks for a code and copies the prompt with it. */
import { REPLAY_BLOCK_CLASS } from "../../../kit/replay-privacy"
import { CodeBlock } from "../../../kit/CodeBlock"
import { CopyMigrationPrompt, WriteMigrationPrompt } from "../../../queries/migration"
import { latestValueOf } from "../../../queries/result"
import { ReadSessionGrants } from "../../../queries/session-grants"
import * as Policy from "@maple/domain/policy"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { afterCopy, afterPrompt, COPY_FIELDS, ENTRY_COPY } from "../../migration/copy-flow"
import { PromptMessage } from "../../migration/messages"
import { CODE_NOTE, COPY_REFUSED, maskedPrompt, promptSentence } from "../../migration/prompt"
import { CopyPromptButton } from "../../migration/view-parts"

const SENTENCE = promptSentence({ _tag: "Move" })

const HandoffDef = Html.component({
	name: "MigrationHandoff",
	props: Schema.Struct({ orgId: Schema.String, requiresSession: Schema.Boolean }),
	model: Schema.Struct(COPY_FIELDS),
	message: PromptMessage,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.requiresSession ? { orgId: props.orgId } : undefined),
		},
	},
})

export const MigrationHandoff = HandoffDef.make({
	init: ($) => $.set(ENTRY_COPY),
	update: {
		ClickedCopy: ($, { source, sentence }) =>
			$.model.minting !== null
				? $.model
				: $.evolve({ minting: source, prompt: null }).run(
						CopyMigrationPrompt.make({ orgId: $.props.orgId, source, sentence }),
					),
		SettledPrompt: ($, message) => {
			const { state, request } = afterPrompt(message)
			return $.evolve(state).run(request)
		},
		WrotePrompt: ($, { source, isWritten }) => {
			const { state, request } = afterCopy(source, $.model.prompt, isWritten)
			return $.evolve(state).run(request)
		},
		ElapsedCopyStatus: ($) => $.evolve({ copied: { ...$.model.copied, status: "idle" } }),
	},
	view: (h, model) => {
		const { prompt } = model
		const isBlocked = prompt !== null && model.minting === null
		return VStack(h, { gap: "2" }).children(
			CodeBlock(h, {
				code: isBlocked ? prompt : maskedPrompt(SENTENCE),
				isPlain: true,
				className: REPLAY_BLOCK_CLASS,
			}),
			CopyPromptButton(
				h,
				{ grants: latestValueOf(h.queries.grants) ?? Policy.allPermissions, model },
				{
					source: "now",
					label: "Copy prompt",
					copiedLabel: "Prompt copied",
					onCopy: PromptMessage.ClickedCopy({ source: "now", sentence: SENTENCE }),
					variant: "default",
					className: "w-full",
				},
			),
			Typography(h, { size: "xs", tone: isBlocked ? "warning" : "muted", as: "p" }).children(
				isBlocked ? COPY_REFUSED : CODE_NOTE,
			),
		)
	},
})

export const migrationHandoffLayers = [CopyMigrationPrompt.layer, WriteMigrationPrompt.layer] as const
