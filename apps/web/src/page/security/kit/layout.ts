import type { AiCardGate } from "@maple/domain/billing"
import { aiCardNotice } from "../../kit/billing/ai-card-gate"
import type { Html, HtmlBuilder } from "foldkit/html"
import { dashboardPage, type DashboardPageOptions } from "../../kit/dashboard-page"
import { linkTabStrip } from "../../kit/underline-tabs"
import { navShell } from "../../kit/nav-shell"
import { Array as Arr } from "effect"
import { vstack } from "@maple/views/ui/stack"
import {
	CODE_TABS,
	type CodeTab,
	DESCRIPTION,
	railFlagsFor,
	type SecurityRailFlags,
	type SecuritySource,
	sectionsOf,
	SOURCE_LABEL,
} from "../../../native/pages/security/sources"
// The frame of each Security source's page: the rail of sources, the source's title block, content.
// Its data (sources, rail rows, tabs, crumbs) is shared with the Effect UI pages in `sources.ts`.

export {
	breadcrumbsOf,
	codeCrumbs,
	detectionFormCrumbs,
	NARROW_TWO_COLUMNS,
	ROOMY_COLUMN,
	securityRailFlags,
	WIDE_COLUMN,
} from "../../../native/pages/security/sources"
export type { CodeTab, SecurityRailFlags, SecuritySource } from "../../../native/pages/security/sources"

/** The rail's rows are all links, so no row sends a message. */
const securityRail = <M>(
	h: HtmlBuilder<M>,
	active: SecuritySource,
	flags: Required<SecurityRailFlags>,
): Html => navShell<M, never>(h, sectionsOf(flags), active, (tab) => tab, "Security sources")

/** The rail in `dashboardPage`'s side slot, which folds into a sheet below `lg`. */
const securityRailOptions = <M>(
	h: HtmlBuilder<M>,
	active: SecuritySource,
	flags: Required<SecurityRailFlags>,
): Pick<DashboardPageOptions, "filters" | "filtersLabel" | "filtersWidth"> => ({
	filters: securityRail(h, active, flags),
	filtersLabel: "Security",
	filtersWidth: "w-56",
})

const codeTabs = <M>(h: HtmlBuilder<M>, active: CodeTab): Html =>
	linkTabStrip(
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

/** The page's blocks at their own height: the scroll area scrolls them, never squeezes them. */
export const stack = <M>(h: HtmlBuilder<M>, children: ReadonlyArray<Html>): Html =>
	vstack(h, { gap: "6", className: "shrink-0" }, children)

type SecurityLayoutOptions = SecurityRailFlags &
	Readonly<{
		source: SecuritySource
		/** The code audit's tab; its tab strip shows only on `code`. */
		codeTab?: CodeTab
		actions?: Html
		/** Dialogs the page owns, rendered after the content. */
		overlay?: ReadonlyArray<Html>
		/** Audits run on Maple AI: on `code`, a notice above the content asks for a card first. */
		aiCardGate?: AiCardGate
	}>

export const securityLayout = <M>(
	h: HtmlBuilder<M>,
	options: SecurityLayoutOptions,
	children: ReadonlyArray<Html>,
): Html =>
	dashboardPage(
		h,
		{
			...securityRailOptions(h, options.source, railFlagsFor(options.source, options)),
			title: SOURCE_LABEL[options.source],
			description: DESCRIPTION[options.source],
			actions: options.actions,
			tabs: options.source === "code" ? codeTabs(h, options.codeTab ?? "overview") : undefined,
			scrollClassName: "pb-8",
		},
		[
			stack(h, [
				...(options.aiCardGate === undefined || options.source !== "code"
					? []
					: [aiCardNotice(h, options.aiCardGate)]),
				...children,
			]),
			...(options.overlay ?? []),
		],
	)
