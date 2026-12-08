// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The coding-agent prompt for an empty state (Effect UI): Copy setup prompt, where it goes, and the
 * agent's progress once a run exists. It reads the org's public key itself: a page passes it to
 * `SignalEmptyState` as `prompt` and provides `setupPromptLayers`.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Effect, Schema } from "effect"
import { AgentHandoff, agentHandoffLayers } from "../pages/onboarding/quick-start/AgentHandoff"
import { SETUP_PROMPT_HINT } from "./agent-handoff"
import { MapleApiV2Client } from "../platform/api-clients"

export const SetupPromptMessage = UiSchema.TaggedEnum({
	/** `null`: the key could not be read, so the prompt cannot be built. */
	LoadedKey: { publicKey: Schema.NullOr(Schema.String) },
})
export type SetupPromptMessage = typeof SetupPromptMessage.Type

/** The public key alone: it sends from servers too, and every member may read it. */
export class FetchSetupPromptKey extends Command.Service<FetchSetupPromptKey>()("kit/FetchSetupPromptKey", {
	success: SetupPromptMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				client.ingestKeys.retrievePublic().pipe(
					Effect.map((key) => SetupPromptMessage.LoadedKey({ publicKey: key.public_key })),
					Effect.orElseSucceed(() => SetupPromptMessage.LoadedKey({ publicKey: null })),
				),
		),
	)
}

export const SetupPromptModel = Schema.Struct({
	isLoaded: Schema.Boolean,
	publicKey: Schema.NullOr(Schema.String),
})
export type SetupPromptModel = typeof SetupPromptModel.Type

const SetupPromptDef = Html.component({
	name: "SetupPrompt",
	model: SetupPromptModel,
	message: SetupPromptMessage,
})

export const SetupPrompt = SetupPromptDef.make({
	init: ($) => $.set({ isLoaded: false, publicKey: null }).run(FetchSetupPromptKey.make()),
	update: {
		LoadedKey: ($, { publicKey }) => $.evolve({ isLoaded: true, publicKey }),
	},
	view: (h, model) => {
		// Without the key there is no prompt: the empty state's own setup link stands alone.
		if (model.isLoaded && model.publicKey === null)
			return h.div.attrs({ class: "hidden", "data-slot": "setup-prompt" })
		return h.div
			.attrs({ class: "flex w-full flex-col items-center gap-2", "data-slot": "setup-prompt" })
			.children(
				// The button's place and the hint hold while the key loads, so nothing shifts when it lands.
				...(model.publicKey === null
					? [
							Skeleton(h, { className: "h-8 w-40 rounded-md" }),
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(SETUP_PROMPT_HINT),
						]
					: [
							AgentHandoff(h, {
								key: "agent",
								props: {
									surface: "empty_state",
									publicKey: model.publicKey,
									showsProgress: true,
									isCompact: true,
								},
							}),
						]),
			)
	},
})

/** For the `Component.provide` of a page whose empty state shows the prompt. */
export const setupPromptLayers = [FetchSetupPromptKey.layer, ...agentHandoffLayers] as const
