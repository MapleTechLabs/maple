// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The coding-agent prompt for an empty state (Effect UI): Copy setup prompt, where it goes, and the
 * agent's progress once a run exists. It reads the org's public key itself: a page passes it to
 * `SignalEmptyState` as `prompt` and provides `setupPromptLayers`.
 */
import { Query } from "effect/ui"
import { Html } from "effect/ui/html"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retrievePublicKeyOrNull } from "../data/ingest-keys"
import { SessionTenant } from "../data/session-tenant"
import { AgentHandoff, agentHandoffLayers } from "../pages/onboarding/quick-start/AgentHandoff"
import { MapleApiV2Client } from "../platform/api-clients"
import { SETUP_PROMPT_HINT } from "./agent-handoff"

/** The key the prompt carries, `null` when this session may not read it. Kept across the pages that ask. */
export class ReadSetupPromptKey extends Query.Service<ReadSetupPromptKey>()("kit/ReadSetupPromptKey", {
	args: { orgId: Schema.String },
	success: Schema.NullOr(Schema.String),
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const tenant = yield* SessionTenant
			const client = yield* MapleApiV2Client
			return () =>
				retrievePublicKeyOrNull.pipe(
					Effect.provideService(SessionTenant, tenant),
					Effect.provideService(MapleApiV2Client, client),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

export const SetupPromptProps = Schema.Struct({ orgId: Schema.String })

const SetupPromptDef = Html.component({
	name: "SetupPrompt",
	props: SetupPromptProps,
	model: Schema.Struct({}),
	message: Schema.Never,
	queries: { key: { query: ReadSetupPromptKey, args: ({ props }) => ({ orgId: props.orgId }) } },
})

export const SetupPrompt = SetupPromptDef.make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const key = h.queries.key
		// No key to carry (not this role's to read, or the read failed): the setup link stands alone.
		if (AsyncResult.isFailure(key) || (AsyncResult.isSuccess(key) && key.value === null))
			return h.div.attrs({ class: "hidden", "data-slot": "setup-prompt" })
		return h.div
			.attrs({ class: "flex w-full flex-col items-center gap-2", "data-slot": "setup-prompt" })
			.children(
				// The button's place and the hint hold while the key loads, so nothing shifts when it lands.
				...(AsyncResult.isSuccess(key) && key.value !== null
					? [
							AgentHandoff(h, {
								key: "agent",
								props: {
									surface: "empty_state",
									publicKey: key.value,
									showsProgress: true,
									isCompact: true,
								},
							}),
						]
					: [
							Skeleton(h, { className: "h-8 w-40 rounded-md sm:h-7" }),
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(SETUP_PROMPT_HINT),
						]),
			)
	},
})

/** For the `Component.provide` of a page whose empty state shows the prompt. */
export const setupPromptLayers = [ReadSetupPromptKey.layer, ...agentHandoffLayers] as const
