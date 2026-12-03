// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Cloudflare's header actions while connected, as `cloudflareHeaderActions`: Reconnect (the consent
 * screen again, where accounts are added or removed) and Disconnect, or "Disconnect all" with the
 * matching confirmation when the grant covers several accounts.
 */
import type { Html } from "@effect/ui/html"
import type { CloudflareIntegrationStatus } from "@maple/domain/http"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { HStack } from "@maple/views/kit/Stack"
import * as AsyncData from "@maple/views/data/async-data"
import { DisconnectDialog, type DisconnectState } from "../detail/IntegrationCard"

/** How many accounts the grant covers; 1 while the status is not in. */
const accountCountOf = (status: Keyed<CloudflareIntegrationStatus, LoadFailure>): number =>
	AsyncData.match(status.data, {
		onIdle: () => 1,
		onLoading: () => 1,
		onFailure: () => 1,
		onStale: () => 1,
		onRefreshing: (data) => data.accounts?.length ?? (data.connected ? 1 : 0),
		onSuccess: (data) => data.accounts?.length ?? (data.connected ? 1 : 0),
	})

/** Whether the grant covers several accounts (labels the actions and picks the disconnect). */
export const isMultiAccount = (status: Keyed<CloudflareIntegrationStatus, LoadFailure>): boolean =>
	accountCountOf(status) > 1

/** The shared disconnect's key: every account at once when there are several. */
export const cloudflareDisconnectKey = (status: Keyed<CloudflareIntegrationStatus, LoadFailure>) =>
	isMultiAccount(status) ? "cloudflare-multi" : "cloudflare"

export type CloudflareHeaderInputs<M> = Readonly<{
	status: Keyed<CloudflareIntegrationStatus, LoadFailure>
	isStarting: boolean
	onConnect: M
	onDisconnect: M
	disconnect: DisconnectState<M>
}>

export const CloudflareHeaderActions = <M>(h: Html.H<M>, inputs: CloudflareHeaderInputs<M>) => {
	const multi = isMultiAccount(inputs.status)
	const busy = inputs.isStarting || inputs.disconnect.isPending
	return HStack(h, { gap: "2" }).children(
		Button(h, { size: "sm", variant: "outline", isDisabled: busy, isLoading: inputs.isStarting }, [
			"Reconnect",
		]).on("click", inputs.onConnect),
		Button(
			h,
			{ size: "sm", variant: "outline", isDisabled: busy, isLoading: inputs.disconnect.isPending },
			[multi ? "Disconnect all" : "Disconnect"],
		).on("click", inputs.onDisconnect),
		DisconnectDialog(h, multi ? "cloudflare-multi" : "cloudflare", inputs.disconnect),
	)
}
