// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Vercel's card on fixture data, for its parity and behaviour tests and the lab. */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Effect, Layer, Schema } from "effect"
import { ShowToast } from "../../../app-requests"
import { VercelStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { VercelCardDef, vercelCardImpl } from "./vercel"
import {
	SyncVercel,
	VercelHeaderActions,
	VercelHeaderStatus,
	VercelSyncDef,
	vercelSyncImpl,
} from "./vercel-header"
import {
	ConnectVercel,
	DiscoverVercel,
	initVercelCard,
	initVercelConfigure,
	SaveVercelSettings,
	type VercelCardModel,
	type VercelConfigure,
} from "./vercel-model"
import type { VercelCase, VercelConfigureCase, VercelHeaderCase } from "./vercel-states"

export const vercelProps = (c: Pick<VercelCase, "grants" | "dialog">): ProviderCardProps => ({
	integration: "vercel",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: c.dialog === "pending" },
	connectedVersion: 0,
})

/** The status answering as `case` has it (never, while loading); writes never answer. */
export const vercelLayer = (c: Pick<VercelCase, "status">) =>
	Layer.mergeAll(
		VercelStatus.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		DiscoverVercel.toLayer(() => Effect.never),
		ConnectVercel.toLayer(() => Effect.never),
		SaveVercelSettings.toLayer(() => Effect.never),
		SyncVercel.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

const configureOf = (c: VercelCase, given: VercelConfigureCase): VercelConfigure => {
	const status = c.status !== undefined && "ok" in c.status ? c.status.ok : null
	const base = initVercelConfigure(given.target, status)
	return {
		...base,
		isConfirmOpen: given.isConfirmOpen === true,
		token: Field.init(given.token ?? ""),
		teams: given.teams ?? null,
		team: given.team ?? null,
		projects: given.projects ?? base.projects,
		draft: { ...base.draft, ...given.draft },
		projectQuery: given.projectQuery ?? "",
		error: given.error ?? null,
		isLookingUp: given.isLookingUp === true,
		isSaving: given.isSaving === true,
	}
}

/** The card as `case` left it: re-applying, or its dialog on a step. */
export const vercelModelOf = (c: VercelCase): VercelCardModel => ({
	...initVercelCard(),
	isReapplying: c.isReapplying === true,
	configure: c.configure === undefined ? null : configureOf(c, c.configure),
})

export const seededVercelCard = (c: VercelCase) =>
	VercelCardDef.make({ ...vercelCardImpl, init: ($) => $.set(vercelModelOf(c)) })

const HostMessage = UiSchema.TaggedEnum({ Noop: {} })

/** The header's slots on fixture data, under one `display: contents` root. */
export const vercelHeaderHost = (c: VercelHeaderCase) => {
	const sync = VercelSyncDef.make({
		...vercelSyncImpl,
		init: ($) => $.set({ isSyncing: c.isSyncing === true }),
	})
	return Html.component({
		name: "VercelHeaderHost",
		props: Schema.Struct({}),
		model: Schema.Struct({}),
		message: HostMessage,
	}).make({
		init: ($) => $.set({}),
		update: { Noop: ($) => $ },
		view: (h) =>
			h.div
				.class("contents")
				.children(
					VercelHeaderStatus(h, c.status, { nowMs: INTEGRATIONS_NOW, timeZone: "UTC" }),
					...VercelHeaderActions(h, c.grants ?? Policy.allPermissions, sync),
				),
	})
}
