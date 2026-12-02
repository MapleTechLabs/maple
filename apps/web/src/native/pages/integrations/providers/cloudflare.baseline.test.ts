// Baselines: the Foldkit Cloudflare card's HTML per state (the card under the header, "Manage zones"
// included) and the header's Reconnect / Disconnect actions, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as ToggleGroup from "@maple/views/ui/toggle-group"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { IntegrationsForbiddenError } from "@maple/domain/http"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { CloudflareMessage } from "../../../../page/infra-integrations/cloudflare/integration/cloudflare"
import { cloudflareHeaderActions } from "../../../../page/infra-integrations/cloudflare/integration/view-cloudflare"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll, withDetailState } from "../detail/foldkit-model"
import { CLOUDFLARE_HEADER_STATES, CLOUDFLARE_STATES, type CloudflareCase } from "./cloudflare-states"

const cf = (message: CloudflareMessage) => Message.GotCloudflareMessage({ message })

const usageAnswer = (model: Model, c: CloudflareCase): ReadonlyArray<Message> =>
	c.usage === undefined
		? []
		: [
				cf(
					CloudflareMessage.CompletedLoadUsage({
						key: model.cloudflareCard.usage.key ?? "",
						result: "ok" in c.usage ? Result.succeed(c.usage.ok) : Result.fail(c.usage.failed),
					}),
				),
			]

const boardMessages = (c: CloudflareCase): ReadonlyArray<Message> => [
	cf(CloudflareMessage.CompletedLoadChartRuntime()),
	...(c.zoneFilter === undefined
		? []
		: [
				cf(
					CloudflareMessage.GotZoneFilterMessage({
						message: ToggleGroup.Message.ClickedItem({ value: c.zoneFilter, index: 1 }),
					}),
				),
			]),
	...(c.zoneSearch === undefined ? [] : [cf(CloudflareMessage.ChangedZoneSearch({ value: c.zoneSearch }))]),
	...(c.zoneSort === undefined ? [] : [cf(CloudflareMessage.ClickedZoneSort({ key: c.zoneSort }))]),
	...(c.workersExpanded === true ? [cf(CloudflareMessage.ClickedWorkersExpand())] : []),
]

const zonesMessages = (c: CloudflareCase): ReadonlyArray<Message> => {
	const zones = c.zones
	if (zones === undefined) return []
	return [
		cf(CloudflareMessage.ClickedManageZones()),
		...(zones.search === undefined
			? []
			: [cf(CloudflareMessage.ChangedManagedZoneSearch({ value: zones.search }))]),
		...(zones.untick === undefined ? [] : [cf(CloudflareMessage.ToggledManagedZone(zones.untick))]),
		...(zones.isSaving === true || zones.error !== undefined
			? [cf(CloudflareMessage.SubmittedZoneSettings())]
			: []),
		...(zones.error === undefined
			? []
			: [
					cf(
						CloudflareMessage.CompletedZones({
							failure: toLoadFailure(new IntegrationsForbiddenError({ message: zones.error })),
						}),
					),
				]),
	]
}

const featureMessages = (c: CloudflareCase): ReadonlyArray<Message> => [
	...(c.isFeatureSaving === true || c.featureError !== undefined
		? [cf(CloudflareMessage.ToggledFeature({ flag: "dnsEnabled" }))]
		: []),
	...(c.featureError === undefined
		? []
		: [
				cf(
					CloudflareMessage.CompletedFeatures({
						failure: toLoadFailure(new IntegrationsForbiddenError({ message: c.featureError })),
					}),
				),
			]),
]

/** The zones dialog settled open, as the kit's dialog baselines draw it (no opening frame). */
const settled = (model: Model, c: CloudflareCase): Model =>
	c.zones === undefined
		? model
		: {
				...model,
				cloudflareCard: {
					...model.cloudflareCard,
					zoneDialog: FoldkitDialog.init("cloudflare-zones", "dialog", { isOpen: true }),
				},
			}

export const cloudflareFoldkitModelOf = (c: CloudflareCase): Model => {
	const entered = foldkitModelOf({
		integration: "cloudflare",
		statuses: c.status === undefined ? {} : { cloudflare: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const answered = sendAll(entered, usageAnswer(entered, c))
	return settled(sendAll(answered, [...boardMessages(c), ...zonesMessages(c), ...featureMessages(c)]), c)
}

describe("Cloudflare card baselines", () => {
	it.each(CLOUDFLARE_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, cloudflareFoldkitModelOf(c), "cloudflare", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/cloudflare-${name}.html`)
	})

	it.each(CLOUDFLARE_HEADER_STATES)("draws the header actions %s", async (name, c) => {
		const model = withDetailState(
			foldkitModelOf({ integration: "cloudflare", statuses: { cloudflare: { ok: c.status } } }),
			{
				...(c.isStarting !== undefined && { isStarting: c.isStarting }),
				...(c.dialog !== undefined && { dialog: c.dialog }),
			},
		)
		const html = await foldkitHtml<Message>((h) => h.div([], cloudflareHeaderActions(h, model)))
		await expect(html).toMatchFileSnapshot(`__parity__/cloudflare-header-${name}.html`)
	})
})
