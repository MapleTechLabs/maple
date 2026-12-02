// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The frame of each Security source's page (Effect UI), as `page/security/kit/layout`. */
import type { AiCardGate } from "@maple/domain/billing"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { AiCardNotice } from "../../kit/AiCardGate"
import { DashboardPage, type RailSheets } from "../../kit/DashboardPage"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { NavShell } from "../../kit/NavShell"
import { NO_RAILS, type PageRails } from "../../outbox"
import { isSafesight } from "../../../platform/brand"
import {
	CODE_TABS,
	type CodeTab,
	DESCRIPTION,
	railFlagsFor,
	type SecurityRailFlags,
	type SecuritySource,
	sectionsOf,
	SOURCE_LABEL,
} from "./sources"

/**
 * The rail every Security page reports: its sheet is named "Security" below `lg`. Safesight's sidebar
 * lists the sources itself, so there the pages have no rail.
 */
export const SECURITY_RAIL: PageRails = isSafesight()
	? NO_RAILS
	: { filters: { label: "Security" }, right: false }

/** The page's blocks at their own height: the scroll area scrolls them, never squeezes them. */
export const SecurityStack = <M>(h: Html.H<M>) => VStack(h, { gap: "6", className: "shrink-0" })

const CodeTabs = <M>(h: Html.H<M>, active: CodeTab) =>
	LinkTabStrip<M>(
		h,
		"Code security audit views",
		Arr.map(CODE_TABS, (entry) => ({
			key: entry.tab,
			href: entry.href,
			label: entry.label,
			icon: entry.icon,
			isCurrent: entry.tab === active,
			isRouteActive: entry.tab === active,
		})),
	)

export type SecurityLayoutOptions<M, RA = never> = SecurityRailFlags &
	Readonly<{
		source: SecuritySource
		/** The code audit's tab; its tab strip shows only on `code`. */
		codeTab?: CodeTab | undefined
		actions?: View.Content<M, RA> | undefined
		/** Dialogs the page owns, drawn after the content (stateful dialog components included). */
		overlay?: View.Children<M> | undefined
		/** Audits run on Maple AI: on `code`, a notice above the content asks for a card first. */
		aiCardGate?: AiCardGate | null | undefined
		/** Below `lg` the rail draws as a sheet (`railSheetsOf`). */
		rails: RailSheets<M>
	}>

export const SecurityLayout = <M, const C extends View.Children<M>, RA = never>(
	h: Html.H<M>,
	options: SecurityLayoutOptions<M, RA>,
	children: C,
) =>
	DashboardPage<M, View.Children<M>, never, RA>(
		h,
		{
			filters: isSafesight()
				? undefined
				: NavShell<M, never>(
						h,
						sectionsOf(railFlagsFor(options.source, options)),
						options.source,
						(tab) => tab,
						"Security sources",
					),
			filtersLabel: "Security",
			filtersWidth: "w-56",
			title: SOURCE_LABEL[options.source],
			description: DESCRIPTION[options.source],
			actions: options.actions,
			tabs: options.source === "code" ? CodeTabs(h, options.codeTab ?? "overview") : undefined,
			scrollClassName: "pb-8",
			rails: options.rails,
		},
		[
			SecurityStack(h).children(
				...(options.source === "code" &&
				options.aiCardGate !== undefined &&
				options.aiCardGate !== null
					? [AiCardNotice(h, options.aiCardGate)]
					: []),
				...children,
			),
			...(options.overlay ?? []),
		],
	)
