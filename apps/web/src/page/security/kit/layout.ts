import type { AiCardGate } from "@maple/domain/billing"
import { aiCardNotice } from "../../kit/billing/ai-card-gate"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../../route"
import type { BreadcrumbEntry } from "../../../shell"
import type { IconName } from "@maple/views/ui/icon"
import { dashboardPage, type DashboardPageOptions } from "../../kit/dashboard-page"
import { linkTabStrip } from "../../kit/underline-tabs"
import { navShell, type NavShellSection } from "../../kit/nav-shell"
import { Array as Arr, Option } from "effect"
import { vstack } from "@maple/views/ui/stack"
// The frame of each Security source's page: the rail of sources, the source's title block, content.
// The code security audit is the one source with tabs of its own (Overview, Findings, Runs).

export type SecuritySource =
	| "findings"
	| "compliance"
	| "code"
	| "dependencies"
	| "secrets"
	| "iac"
	| "runtimes"
	| "exposure"
	| "cloud"
	| "devices"
	| "auditLog"
	| "detections"
export type CodeTab = "overview" | "findings" | "runs"

const SOURCE_LABEL = {
	findings: "All findings",
	compliance: "Compliance",
	code: "Code security audit",
	dependencies: "Dependencies",
	secrets: "Secrets",
	iac: "Infrastructure as code",
	runtimes: "Runtimes",
	exposure: "Exposure",
	cloud: "Cloud",
	devices: "Devices",
	auditLog: "Audit log",
	detections: "Detections",
} satisfies Record<SecuritySource, string>

/** Cloud findings. */
const CLOUD_ITEM: NavShellSection<never>["items"][number] = {
	kind: "link",
	id: "cloud",
	label: SOURCE_LABEL.cloud,
	icon: "CloudNodesIcon",
	href: hrefOf(AppRoute.SecurityCloud({ search: {} })),
}

/** Repository scans for secrets and misconfigurations, for an org in the `securityPosture` rollout. */
const POSTURE_ITEMS: ReadonlyArray<NavShellSection<never>["items"][number]> = [
	{
		kind: "link",
		id: "secrets",
		label: SOURCE_LABEL.secrets,
		icon: "KeyIcon",
		href: hrefOf(AppRoute.SecuritySecrets()),
	},
	{
		kind: "link",
		id: "iac",
		label: SOURCE_LABEL.iac,
		icon: "FileCodeIcon",
		href: hrefOf(AppRoute.SecurityIac()),
	},
]

/** Every source's findings on one list, for an org in the `securityPosture` rollout. */
const FINDINGS_ITEM: NavShellSection<never>["items"][number] = {
	kind: "link",
	id: "findings",
	label: SOURCE_LABEL.findings,
	icon: "ShieldIcon",
	href: hrefOf(AppRoute.SecurityFindings({ search: {} })),
}

/** Controls of SOC 2, ISO 27001 and CIS AWS read against the findings, in the same rollout. */
const COMPLIANCE_ITEM: NavShellSection<never>["items"][number] = {
	kind: "link",
	id: "compliance",
	label: SOURCE_LABEL.compliance,
	icon: "ShieldCheckIcon",
	href: hrefOf(AppRoute.SecurityCompliance({ search: {} })),
}

/** Which flagged rows the rail lists. */
export type SecurityRailFlags = Readonly<{
	/** The org is in the `securityPosture` rollout: the rail lists All findings, Compliance, Secrets and Infrastructure as code. */
	hasFindings?: boolean
}>

/** The rail's flagged rows from the page context. */
export const securityRailFlags = (
	context: Readonly<{ hasSecurityPosture?: boolean }>,
): Required<SecurityRailFlags> => ({
	hasFindings: context.hasSecurityPosture === true,
})

const sectionsOf = (flags: Required<SecurityRailFlags>): ReadonlyArray<NavShellSection<never>> => [
	{
		id: "sources",
		title: "Sources",
		items: [
			...(flags.hasFindings ? [FINDINGS_ITEM, COMPLIANCE_ITEM] : []),
			{
				kind: "link",
				id: "code",
				label: SOURCE_LABEL.code,
				icon: "CodeIcon",
				href: hrefOf(AppRoute.SecurityCode()),
			},
			{
				kind: "link",
				id: "dependencies",
				label: SOURCE_LABEL.dependencies,
				icon: "CubeIcon",
				href: hrefOf(AppRoute.SecurityDependencies({ search: {} })),
			},
			...(flags.hasFindings ? POSTURE_ITEMS : []),
			{
				kind: "link",
				id: "runtimes",
				label: SOURCE_LABEL.runtimes,
				icon: "MicrochipIcon",
				href: hrefOf(AppRoute.SecurityRuntimes()),
			},
			{
				kind: "link",
				id: "exposure",
				label: SOURCE_LABEL.exposure,
				icon: "GlobeIcon",
				href: hrefOf(AppRoute.SecurityExposure()),
			},
			CLOUD_ITEM,
			{
				kind: "link",
				id: "devices",
				label: SOURCE_LABEL.devices,
				icon: "LaptopIcon",
				href: hrefOf(AppRoute.SecurityDevices()),
			},
		],
	},
	{
		id: "activity",
		title: "Activity",
		items: [
			{
				kind: "link",
				id: "auditLog",
				label: SOURCE_LABEL.auditLog,
				icon: "HistoryIcon",
				href: hrefOf(AppRoute.SecurityAuditLog({ search: {} })),
			},
			{
				kind: "link",
				id: "detections",
				label: SOURCE_LABEL.detections,
				icon: "RadarIcon",
				href: hrefOf(AppRoute.SecurityDetections()),
			},
		],
	},
]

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

const CODE_TABS: ReadonlyArray<{ tab: CodeTab; label: string; icon: IconName; href: string }> = [
	{ tab: "overview", label: "Overview", icon: "ShieldCheckIcon", href: hrefOf(AppRoute.SecurityCode()) },
	{
		tab: "findings",
		label: "Findings",
		icon: "CircleWarningIcon",
		href: hrefOf(AppRoute.SecurityCodeFindings({ search: {} })),
	},
	{
		tab: "runs",
		label: "Runs",
		icon: "PlayRotateClockwiseIcon",
		href: hrefOf(AppRoute.SecurityCodeRuns({ search: {} })),
	},
]

/** `/security`, which opens All findings, or the code audit outside the `securityPosture` rollout. */
const SECURITY_CRUMB: BreadcrumbEntry = { label: "Security", href: hrefOf(AppRoute.Security()) }

/** `Security › <source>`, then the code audit's tab when it is not its overview. */
export const breadcrumbsOf = (
	source: SecuritySource,
	tab: CodeTab = "overview",
): ReadonlyArray<BreadcrumbEntry> => {
	const label = Option.match(
		Arr.findFirst(CODE_TABS, (entry) => entry.tab === tab),
		{ onNone: () => "", onSome: (entry) => entry.label },
	)
	return source === "code" && tab !== "overview"
		? [SECURITY_CRUMB, { label: SOURCE_LABEL.code, href: hrefOf(AppRoute.SecurityCode()) }, { label }]
		: [SECURITY_CRUMB, { label: SOURCE_LABEL[source] }]
}

/** The code audit's crumbs above a run or finding, then the list it leads back to. */
export const codeCrumbs = (back: BreadcrumbEntry): ReadonlyArray<BreadcrumbEntry> => [
	SECURITY_CRUMB,
	{ label: SOURCE_LABEL.code, href: hrefOf(AppRoute.SecurityCode()) },
	back,
]

/** The crumbs above the detection editor: the list it leads back to. */
export const detectionFormCrumbs = (): ReadonlyArray<BreadcrumbEntry> => [
	SECURITY_CRUMB,
	{ label: SOURCE_LABEL.detections, href: hrefOf(AppRoute.SecurityDetections()) },
]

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

const DESCRIPTION = {
	findings:
		"Every source's findings on one list, worst first: code, dependencies, exposure, runtimes, cloud and devices.",
	compliance:
		"How ready each framework's controls look from your findings and setup. Readiness, not an audit or a certification.",
	code: "Deep code audits of your connected repositories. Findings are visible to roles that open the Security Center.",
	exposure: "Scanners probing your HTTP services over the last 7 days, read from server spans.",
	cloud: "Findings from AWS security services and Google Cloud Security Command Center, matched to the services they affect.",
	devices: "Failing policies and vulnerable software from your device management tools, synced every hour.",
	runtimes:
		"The language runtime each service reports, checked for known vulnerabilities and end-of-life dates.",
	dependencies:
		"Known vulnerable packages in your connected repositories' lockfiles, rescanned on every push.",
	secrets:
		"Credentials committed to your connected repositories, anywhere in their history. Rescanned on every push.",
	iac: "Misconfigurations in Terraform, CloudFormation, Kubernetes, Helm and Dockerfiles in your connected repositories.",
	auditLog:
		"Who changed what, and what was refused, in Maple and your connected platforms. Visible to roles that read the audit log.",
	detections:
		"A detection opens an alert incident when enough matching audit events arrive within its window.",
} satisfies Record<SecuritySource, string>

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
			...securityRailOptions(h, options.source, {
				hasFindings:
					options.hasFindings === true ||
					options.source === "findings" ||
					options.source === "compliance" ||
					options.source === "secrets" ||
					options.source === "iac",
			}),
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

/** A four-tile stat rail keeps two columns until the page is wide enough for four. */
export const NARROW_TWO_COLUMNS = "md:grid-cols-2 xl:grid-cols-4 md:divide-y xl:divide-y-0"

/** A table column phones drop; what they still need from it rides in the row's first cell. */
export const WIDE_COLUMN = "hidden sm:table-cell"

/** A column only a wide screen has room for beside the rail. */
export const ROOMY_COLUMN = "hidden min-[1680px]:table-cell"
