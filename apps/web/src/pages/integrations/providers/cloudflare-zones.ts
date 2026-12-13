// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * "Manage zones": which of each connected account's zones Maple collects, as
 * `page/infra-integrations/cloudflare/integration/view-cloudflare-zones`.
 */
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Checkbox, labelId as checkboxLabelId } from "@maple/views/kit/Checkbox"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl, labelId as switchLabelId } from "@maple/views/kit/Switch"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { ZoneChoice } from "../../infra-integrations/model/cloudflare/integration/cloudflare"
import { type CloudflareCardModel, CloudflareCardMessage as Msg } from "./cloudflare-model"

type H = Html.H<Msg>

const ZoneRow = (h: H, accountId: string, zone: ZoneChoice["zones"][number]) => {
	const inputId = `cf-zone-${accountId}-${zone.id}`
	return Label(h, {
		className:
			"flex min-w-0 gap-2.5 px-3 py-1.5 text-sm font-normal sm:text-sm hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.key(inputId)
		.attr("id", checkboxLabelId(inputId))
		.children(
			...Checkbox(h, {
				id: `${inputId}-root`,
				inputId,
				isChecked: zone.watched,
				onToggle: Msg.ToggledManagedZone({ accountId, zoneId: zone.id }),
			}),
			Typography(h, { truncate: true }).children(zone.name),
		)
}

const AccountSection = (h: H, account: ZoneChoice, query: string, isMulti: boolean) => {
	const shown = Arr.filter(
		account.zones,
		(zone) => query === "" || Str.includes(query)(Str.toLowerCase(zone.name)),
	)
	const watched = Arr.filter(account.zones, (zone) => zone.watched).length
	const switchInputId = `cf-zones-new-${account.accountId}`
	const selectLink = (label: string, value: boolean) => {
		const link = TextLinkButton(h, { size: "xs", weight: "normal", isDisabled: shown.length === 0 })
		return (
			shown.length === 0
				? link
				: link.on(
						"click",
						Msg.ClickedSetAccountZones({ accountId: account.accountId, watched: value }),
					)
		).children(label)
	}
	return VStack(h, { gap: "2", as: "section" })
		.key(account.accountId)
		.children(
			isMulti
				? Heading(h, { level: 3, variant: "section" }).children(
						account.accountName ?? account.accountId,
					)
				: null,
			Label(h, { className: "flex justify-between gap-3 text-sm font-normal sm:text-sm" })
				.attr("id", switchLabelId(switchInputId))
				.children(
					h.span.children("Collect new zones automatically"),
					...SwitchControl(h, {
						id: `${switchInputId}-root`,
						inputId: switchInputId,
						isChecked: account.watchNewZones,
						labelledBy: switchLabelId(switchInputId),
						onToggle: Msg.ToggledWatchNewZones({ accountId: account.accountId }),
					}),
				),
			HStack(h, { gap: "3", className: typographyClass({ size: "xs", tone: "muted" }) }).children(
				h.span
					.class("mr-auto")
					.children(`${watched} of ${countLabel(account.zones.length, "zone")} collected`),
				selectLink("Select all", true),
				selectLink("Select none", false),
			),
			shown.length === 0
				? h.p
						.class(
							"rounded-md border border-border-subtle px-3 py-4 text-xs text-muted-foreground",
						)
						.children(
							account.zones.length === 0
								? "No zones found yet"
								: "No zones match these filters",
						)
				: VStack(h, {
						className:
							"max-h-64 overflow-y-auto overscroll-contain rounded-md border border-border-subtle py-1",
					}).children(...Arr.map(shown, (zone) => ZoneRow(h, account.accountId, zone))),
		)
}

export const ZonesDialog = (h: H, model: CloudflareCardModel) => {
	const query = Str.toLowerCase(Str.trim(model.zoneDraftSearch))
	const isMulti = model.zoneDraft.length > 1
	const zoneCount = Arr.reduce(model.zoneDraft, 0, (sum, account) => Num.sum(sum, account.zones.length))
	return FormDialog(h, {
		id: "cloudflare-zones",
		open: model.isZonesOpen,
		onClose: Msg.ClosedZones(),
		title: "Manage zones",
		description:
			"Maple collects analytics only for checked zones. Data already collected for a paused zone stays.",
		onSubmit: Msg.SubmittedZoneSettings(),
		submitLabel: "Save zones",
		isPending: model.isSavingZones,
		panelClassName: vstackClass({ gap: "5" }),
		fields: [
			zoneCount > 8
				? SearchInput(h, {
						id: "cloudflare-zones-search",
						value: model.zoneDraftSearch,
						placeholder: "Filter zones…",
						ariaLabel: "Filter zones by name",
						onInput: (value) => Msg.ChangedManagedZoneSearch({ value }),
						onClear: Msg.ChangedManagedZoneSearch({ value: "" }),
					})
				: null,
			...Arr.map(model.zoneDraft, (account) => AccountSection(h, account, query, isMulti)),
			model.zoneSaveError === null
				? null
				: Alert(h, { variant: "crit" }).children(
						Icon(h, "CircleWarningIcon"),
						AlertDescription(h).children(model.zoneSaveError),
					),
		],
	})
}
