// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub's frame: the section's title, its one primary action, its body and the dialogs. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, type MenuItemEntry, MenuView } from "@maple/views/kit/MenuView"
import { splitButtonClass } from "@maple/views/kit/SplitButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Option } from "effect"
import { newScheduleHref } from "../../../model/alerts/shared/oncall-schedules"
import { newSloHref } from "../../../model/alerts/shared/slo-commands"
import { createHref } from "../../../model/kit/alert-links"
import { denialReason } from "../../../model/kit/session-grants"
import { newMonitorHref } from "../../../model/kit/uptime/commands"
import type { AlertsTab } from "../../../../route/search"
import { DashboardPage } from "../../../kit/DashboardPage"
import { GatedControl, GatedLinkButton } from "../../../kit/GatedControl"
import { SyncDegradedBanner } from "../../../kit/SyncDegradedBanner"
import { isFirstRun } from "./derive"
import { HubMessage as Msg } from "./messages"
import { canManageAlerts, type HubState, listOf } from "./state"
import { HubBody } from "./view-body"
import { HubDialogs } from "./view-dialogs"

type H = Html.H<Msg>

export const TAB_LABEL = {
	inbox: "Inbox",
	rules: "Rules",
	uptime: "Uptime",
	slos: "SLOs",
	silences: "Silences",
	maintenance: "Maintenance",
	"on-call": "On-call",
	routing: "Routing",
} as const satisfies Record<AlertsTab, string>

const TAB_DESCRIPTION = {
	inbox: "Incidents opened by your rules, monitors and SLOs.",
	rules: "The conditions that open an incident, and where each one notifies.",
	uptime: "Monitors that check your endpoints and services on a schedule.",
	slos: "Objectives over a rolling window, and how much error budget each has left.",
	silences: "Rules, services or environments muted for a while. Incidents still open, but no one is paged.",
	maintenance: "Recurring windows that silence alerts on a schedule, such as a weekly deploy.",
	"on-call": "Who gets paged, on which schedule, and how alerts escalate.",
	routing: "Where notifications go, and a log of every delivery.",
} as const satisfies Record<AlertsTab, string>

/** The id of the header's "New rule" chevron menu; its list in the DOM holds the Inbox's list keys. */
export const NEW_RULE_MENU_ID = "alerts-new-rule-menu"

/** The denial a create item shows to a viewer without `permission`, else none. */
const lockFor = (s: HubState, permission: Policy.Permission): string | undefined =>
	Policy.can(s.grants, permission) ? undefined : denialReason(permission)

/** A "New rule" menu row: icon, label and one line of what it watches. */
const newRuleItem = (
	h: H,
	value: string,
	label: string,
	iconName: IconName,
	description: string,
	lockedReason: string | undefined,
): MenuEntry<Msg> => {
	const entry: MenuItemEntry<Msg> = {
		_tag: "Item",
		value,
		label,
		content: [
			Icon(h, iconName, { className: "mt-0.5 self-start" }),
			VStack(h, { gap: "0.5", shrink: true, as: "span" }).children(
				Typography(h, { size: "sm" }).children(label),
				Typography(h, { size: "xs", tone: "muted", className: "whitespace-normal" }).children(
					description,
				),
			),
		],
	}
	return lockedReason === undefined
		? entry
		: { ...entry, isDisabled: true, tooltip: { content: [lockedReason] } }
}

/** The Inbox's and Rules' split create button: a telemetry rule, and behind the chevron every kind. */
const NewRuleButton = (h: H, s: HubState) =>
	HStack(h, { align: "center" }).children(
		GatedLinkButton(
			h,
			s,
			"alerts:manage",
			{
				size: "sm",
				href: createHref({ serviceName: s.props.search.serviceName }),
				className: splitButtonClass("lead"),
			},
			[Icon(h, "PlusIcon"), "New rule"],
		),
		Menu(h, {
			key: NEW_RULE_MENU_ID,
			props: { id: NEW_RULE_MENU_ID, align: "end" },
			onEmit: (event) =>
				event._tag === "SelectedItem" ? Msg.PickedNewRule({ value: event.value }) : undefined,
			view: (menu) =>
				MenuView(h, menu, {
					entries: [
						newRuleItem(
							h,
							"telemetry",
							"Telemetry rule",
							"ChartLineIcon",
							"Error rate, latency or any query on traces, logs and metrics.",
							lockFor(s, "alerts:manage"),
						),
						newRuleItem(
							h,
							"anomaly",
							"Anomaly rule",
							"PulseIcon",
							"Route what Maple's anomaly detector finds for some services, environments or signals.",
							lockFor(s, "alerts:manage"),
						),
						// Each kind is locked by the permission the API checks on its create.
						newRuleItem(
							h,
							"uptime",
							"Uptime check",
							"GlobeIcon",
							"Check a URL, port, DNS record or cron job from outside.",
							lockFor(s, "uptime_monitors:manage"),
						),
						newRuleItem(
							h,
							"slo",
							"SLO",
							"GaugeIcon",
							"An error budget on a service's availability or latency, with burn-rate alerts.",
							lockFor(s, "slos:manage"),
						),
					],
					className: "w-80",
					toView: ({ trigger, withTrigger }) =>
						h.div
							.class("contents")
							.children(
								...withTrigger(
									trigger(
										Button(
											h,
											{ size: "sm", className: cn(splitButtonClass("tail"), "px-2") },
											[Icon(h, "ChevronDownIcon", { className: "size-3.5" })],
										),
									).attr("aria-label", "More rule types"),
								),
							),
				}),
		}),
	)

const primaryLink = (h: H, s: HubState, href: string, label: string, permission: Policy.Permission) =>
	GatedControl(h, s, permission, (isDisabled) =>
		isDisabled
			? Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), label])
			: LinkButton(h, { size: "sm", href }, [Icon(h, "PlusIcon"), label]),
	)

const primaryButton = (h: H, s: HubState, onClick: Msg, label: string, isBusy = false) =>
	GatedControl(h, s, "alerts:manage", (isLocked) =>
		Button(h, { size: "sm", isDisabled: isLocked || isBusy }, [Icon(h, "PlusIcon"), label]).on(
			"click",
			onClick,
		),
	)

/**
 * The header's one primary action: what the open section lists. A section whose empty state
 * already offers it shows none until it has rows, and a viewer who can't create it sees none.
 */
const headerActions = (h: H, s: HubState): View.Content<Msg> | undefined => {
	const tab = s.props.tab
	// An analyst follows incidents and sets nothing up.
	if (s.props.context.audience === "analyst") return undefined
	if (tab === "inbox" || tab === "rules")
		// The first-run empty state offers the templates and "Start from scratch" to who can create.
		return canManageAlerts(s) &&
			Option.exists(s.overview, (data) => isFirstRun(s.props.search.signal, data, tab))
			? undefined
			: NewRuleButton(h, s)
	const serviceName = s.props.search.serviceName
	switch (tab) {
		case "uptime":
			return listOf(s.monitors).length > 0
				? primaryLink(h, s, newMonitorHref({ serviceName }), "New monitor", "uptime_monitors:manage")
				: undefined
		case "slos":
			return listOf(s.slos).length > 0
				? primaryLink(h, s, newSloHref({ serviceName }), "New SLO", "slos:manage")
				: undefined
		case "silences":
			return primaryButton(h, s, Msg.ClickedNewSilence(), "New silence")
		case "maintenance":
			return listOf(s.windows).length > 0
				? primaryButton(h, s, Msg.ClickedNewWindow(), "New window", s.model.nowMs === null)
				: undefined
		case "on-call":
			return listOf(s.schedules).length > 0
				? primaryLink(h, s, newScheduleHref(), "New schedule", "oncall:manage")
				: undefined
		case "routing":
			return s.destinations.length > 0
				? primaryButton(h, s, Msg.ClickedNewDestination(), "Add destination")
				: undefined
	}
}

export const HubView = (h: H, s: HubState) => {
	const tab = s.props.tab
	return h.div
		.class("contents")
		.children(
			DashboardPage(
				h,
				{ title: TAB_LABEL[tab], description: TAB_DESCRIPTION[tab], actions: headerActions(h, s) },
				[s.isDegraded && SyncDegradedBanner(h, "this list", Msg.ClickedRetryLoad()), HubBody(h, s)],
			),
			...HubDialogs(h, s),
		)
}
