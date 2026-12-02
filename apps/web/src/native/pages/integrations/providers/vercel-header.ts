// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Vercel's part of the integration header while connected, as `view-vercel`'s `vercelHeaderStatus`
 * and `vercelHeaderActions`: the health chip with the team and sync times, then Sync now (its own
 * small component, since it writes) and the way to `/infra/vercel`.
 */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Effect, Schema, String as Str } from "effect"
import { vercelHealthChip } from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { AppRoute, hrefOf } from "../../../../route"
import { ShowToast } from "../../../app-requests"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { RetryStatuses } from "../hub-messages"

/** Asks Maple to read the team's drains and projects now. */
export class SyncVercel extends Command.Service<SyncVercel>()("integrations/SyncVercel", {
	args: {},
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => client.integrations.vercelSync().pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** The health chip, then the team, when it connected and when Maple last synced it. */
export const VercelHeaderStatus = <M>(
	h: Html.H<M>,
	status: VercelIntegrationStatus,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) => {
	const chip = vercelHealthChip(status)
	const team = status.team
	return HStack(h, { gap: "2", wrap: true }).children(
		Badge(h, { variant: chip.tone === "neutral" ? "outline" : chip.tone }).children(chip.label),
		Typography(h, { size: "xs", tone: "muted" }).children(
			...(team === null
				? []
				: [
						`Team ${team.name}`,
						...(team.plan == null ? [] : [` (${Str.capitalize(team.plan)})`]),
						" · ",
					]),
			...(status.connectedAt === null
				? []
				: [
						RelativeTime(h, {
							value: status.connectedAt,
							nowMs: clock.nowMs,
							timeZone: clock.timeZone,
							variant: "orDate",
							prefix: "connected",
						}),
						" · ",
					]),
			status.lastSuccessAt === null
				? "waiting for the first sync"
				: RelativeTime(h, {
						value: status.lastSuccessAt,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						prefix: "synced",
					}),
		),
	)
}

const Msg = UiSchema.TaggedEnum({
	ClickedSync: {},
	CompletedSync: { failure: Schema.NullOr(LoadFailure) },
})
type Msg = typeof Msg.Type

export const VercelSyncDef = Html.component({
	name: "VercelSync",
	props: Schema.Struct({ grants: Schema.Array(Policy.PermissionName) }),
	model: Schema.Struct({ isSyncing: Schema.Boolean }),
	message: Msg,
})

type SyncImpl = Parameters<typeof VercelSyncDef.make>[0]

export const vercelSyncImpl: SyncImpl = {
	init: ($) => $.set({ isSyncing: false }),
	update: {
		ClickedSync: ($) =>
			$.model.isSyncing || !Policy.can($.props.grants, "integrations:manage")
				? $
				: $.evolve({ isSyncing: true }).run(
						SyncVercel.make({}).pipe(
							Command.match({
								onSuccess: () => Msg.CompletedSync({ failure: null }),
								onFailure: (failure) => Msg.CompletedSync({ failure }),
							}),
						),
					),
		CompletedSync: ($, { failure }) =>
			failure === null
				? $.evolve({ isSyncing: false }).run(RetryStatuses.make({ names: ["vercel"] }))
				: $.evolve({ isSyncing: false }).run(
						ShowToast.make({
							type: "error",
							title: "Couldn't sync Vercel",
							description: failure.message,
						}),
					),
	},
	view: (h, model) =>
		GatedControl(h, h.props, "integrations:manage", (isDisabled) => {
			const button = Button(
				h,
				{ size: "sm", variant: "outline", isLoading: model.isSyncing, isDisabled },
				[Icon(h, "ArrowRotateClockwiseIcon"), "Sync now"],
			)
			return isDisabled ? button : button.on("click", Msg.ClickedSync())
		}),
}

export const VercelSync = VercelSyncDef.make(vercelSyncImpl)

/** Sync now for admins, and the way to the Vercel dashboard; `sync` is a seeded one in tests. */
export const VercelHeaderActions = <M>(
	h: Html.H<M>,
	grants: ReadonlyArray<Policy.Permission>,
	sync: typeof VercelSync = VercelSync,
) => [
	sync(h, { key: "vercel-sync", props: { grants } }),
	LinkButton(h, { size: "sm", href: hrefOf(AppRoute.InfraVercel({ search: {} })) }, [
		"Open Vercel dashboard",
		Icon(h, "ArrowRightIcon"),
	]),
]

/** Vercel's header slots while it is connected: its status line, then Sync now and the dashboard link. */
export const vercelHeaderSlots = <M>(
	h: Html.H<M>,
	inputs: Readonly<{
		status: VercelIntegrationStatus | null
		nowMs: number
		timeZone: string
		grants: ReadonlyArray<Policy.Permission>
	}>,
) =>
	inputs.status === null || !inputs.status.connected
		? {}
		: {
				statusLine: VercelHeaderStatus(h, inputs.status, inputs),
				actions: VercelHeaderActions(h, inputs.grants),
			}
