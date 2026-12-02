// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as AsyncData from "@maple/views/data/async-data"
import { monitorHref, newMonitorHref, uptimeTabHref } from "../../../page/kit/uptime/commands"
import { displayStatus, formatShare, targetLine, uptimeShare } from "../../../page/kit/uptime/derive"
import { RecentChecksStrip, UptimePanelBody, UptimeStatusChip } from "../../kit/UptimeParts"
import type { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"
import { Array as Arr } from "effect"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Overview's Uptime card: this service's monitors, checked from outside.

type H = Html.H<Message>

/** Nothing until the monitors answer, and nothing when none watches this service. */
export const uptimePanel = (h: H, model: Detail) => {
	const monitors = Arr.filter(
		AsyncData.getOrElse(model.uptimeMonitors, () => []),
		(monitor) => monitor.service_name === model.serviceName,
	)
	if (monitors.length === 0) return null
	const nowMs = model.nowMs ?? 0
	return Panel(h).children(
		PanelHeader(h, {
			title: "Uptime",
			scope: Typography(h, { size: "2xs", tone: "subtle" }).children("checked from outside"),
			action: TextLink(h, { size: "xs", href: uptimeTabHref() }).children("Open in Alerts"),
		}),
		UptimePanelBody(h).children(
			VStack(h, { gap: "3", as: "ul" }).children(
				Arr.map(monitors, (monitor) => {
					const isPaused = displayStatus(monitor) === "paused"
					return VStack(h, { gap: "1.5", as: "li" })
						.key(monitor.id)
						.children(
							HStack(h, { gap: "3", justify: "between" }).children(
								HStack(h, { gap: "2", shrink: true }).children(
									TextLink(h, {
										href: monitorHref(monitor.id),
										tone: "inherit",
										size: "sm",
										className: "block truncate",
									}).children(targetLine(monitor, nowMs)),
									displayStatus(monitor) === "up"
										? []
										: [UptimeStatusChip(h, monitor, nowMs)],
								),
								Typography(h, {
									size: "xs",
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(
									isPaused ? "Paused" : formatShare(uptimeShare(monitor.state.recent)),
								),
							),
							RecentChecksStrip(h, {
								recent: monitor.state.recent,
								slots: 40,
								isMuted: isPaused,
							}),
						)
				}),
			),
			...(model.canCreateUptimeMonitors
				? [
						TextLink(h, {
							tone: "muted",
							href: newMonitorHref({ serviceName: model.serviceName }),
							size: "xs",
							className: "mt-3 gap-1.5",
						}).children(Icon(h, "PlusIcon", { size: 14 }), "Add uptime check for this service"),
					]
				: []),
		),
	)
}
