/** The zone's right rail (Effect UI), as the Foldkit `cloudflare/zone/view-rail`. */
import type { Html } from "effect/ui/html"
import { formatBytes, formatNumber } from "@maple/ui/lib/format"
import { DetailRailGroup, DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import type { ZoneRow } from "../model/cloudflare/data"
import type { ZoneRailDns, ZoneTab } from "./derive"

const RailLink = <M>(h: Html.H<M>, name: IconName, onClick: M, children: ReadonlyArray<string>) =>
	TextLinkButton(h, { isMono: true, size: "xs", className: "gap-1.5 text-left" })
		.on("click", onClick)
		.children(Icon(h, name, { className: "size-3.5 shrink-0" }), ...children)

const Note = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(text)

export type ZoneRailInputs<M> = Readonly<{
	serviceName: string
	accountName: string | null
	zoneRow: ZoneRow | null
	dns: ZoneRailDns | null
	/** `null` until the read answers; then `isFirewallFailed` tells a failure from a load. */
	firewallEvents: number | null
	isFirewallFailed: boolean
	onTab: (tab: ZoneTab) => M
}>

export const ZoneRail = <M>(h: Html.H<M>, inputs: ZoneRailInputs<M>) => {
	const { zoneRow, dns, firewallEvents } = inputs
	const hasLatency = zoneRow !== null && (zoneRow.ttfbP99Ms > 0 || zoneRow.originP99Ms > 0)
	return VStack(h).children(
		DetailRailGroup(h, "Zone").children(
			DetailRailMetaRow(h, {
				icon: "TagIcon",
				label: "service",
				value: inputs.serviceName,
				copyable: true,
			}),
			DetailRailMetaRow(h, { icon: "UserIcon", label: "account", value: inputs.accountName }),
			DetailRailMetaRow(h, {
				icon: "ArrowUpDownIcon",
				label: "bandwidth",
				value: zoneRow === null ? null : formatBytes(zoneRow.bytes),
			}),
			DetailRailMetaRow(h, {
				icon: "EyeIcon",
				label: "visits",
				value: zoneRow === null ? null : formatNumber(zoneRow.visits),
			}),
			DetailRailMetaRow(h, {
				icon: "StopwatchIcon",
				label: "latency",
				value: zoneRow === null ? null : hasLatency ? "reported" : "not on this plan",
			}),
		),
		dns === null
			? null
			: DetailRailGroup(h, "DNS").children(
					RailLink(h, "GlobeIcon", inputs.onTab("dns"), [formatNumber(dns.queries), " queries"]),
					Note(
						h,
						dns.alwaysNxdomain === 0
							? "Every listed name resolves."
							: `${dns.alwaysNxdomain} ${dns.alwaysNxdomain === 1 ? "name answers" : "names answer"} NXDOMAIN every time.`,
					),
				),
		firewallEvents === null && !inputs.isFirewallFailed
			? null
			: DetailRailGroup(h, "Security").children(
					firewallEvents === null
						? Note(h, "Couldn't load firewall events.")
						: firewallEvents === 0
							? Note(h, "No firewall events in this window")
							: RailLink(h, "ShieldCheckIcon", inputs.onTab("security"), [
									formatNumber(firewallEvents),
									" firewall events",
								]),
				),
	)
}
