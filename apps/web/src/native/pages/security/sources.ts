/** The Security frame as data: its sources, the rail's sections, the code audit's tabs and the crumbs. */
import type { IconName } from "@maple/views/ui/icon.helpers"
import { Array as Arr, Option } from "effect"
import type { NavShellSection } from "../../kit/NavShell"
import { AppRoute, hrefOf } from "../../../route"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { BRAND } from "../../../platform/brand"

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

export const SOURCE_LABEL = {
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

type RailItem = NavShellSection<never>["items"][number]

const link = (id: SecuritySource, icon: IconName, href: string): RailItem => ({
	kind: "link",
	id,
	label: SOURCE_LABEL[id],
	icon,
	href,
})

/** Which flagged rows the rail lists. */
export type SecurityRailFlags = Readonly<{
	/** The org is in the `securityPosture` rollout: the rail lists All findings, Compliance, Secrets and Infrastructure as code. */
	hasFindings?: boolean
}>

/** The rail's flagged rows from the page context. */
export const securityRailFlags = (
	context: Readonly<{ hasSecurityPosture?: boolean | undefined }>,
): Required<SecurityRailFlags> => ({
	hasFindings: context.hasSecurityPosture === true,
})

/** The rollout's own pages always list its rows: a reader there is in it. */
export const railFlagsFor = (
	source: SecuritySource,
	flags: SecurityRailFlags,
): Required<SecurityRailFlags> => ({
	hasFindings:
		flags.hasFindings === true ||
		source === "findings" ||
		source === "compliance" ||
		source === "secrets" ||
		source === "iac",
})

export const sectionsOf = (flags: Required<SecurityRailFlags>): ReadonlyArray<NavShellSection<never>> => [
	{
		id: "sources",
		title: "Sources",
		items: [
			...(flags.hasFindings
				? [
						link("findings", "ShieldIcon", hrefOf(AppRoute.SecurityFindings({ search: {} }))),
						link(
							"compliance",
							"ShieldCheckIcon",
							hrefOf(AppRoute.SecurityCompliance({ search: {} })),
						),
					]
				: []),
			link("code", "CodeIcon", hrefOf(AppRoute.SecurityCode())),
			link("dependencies", "CubeIcon", hrefOf(AppRoute.SecurityDependencies({ search: {} }))),
			...(flags.hasFindings
				? [
						link("secrets", "KeyIcon", hrefOf(AppRoute.SecuritySecrets())),
						link("iac", "FileCodeIcon", hrefOf(AppRoute.SecurityIac())),
					]
				: []),
			link("runtimes", "MicrochipIcon", hrefOf(AppRoute.SecurityRuntimes())),
			link("exposure", "GlobeIcon", hrefOf(AppRoute.SecurityExposure())),
			link("cloud", "CloudNodesIcon", hrefOf(AppRoute.SecurityCloud({ search: {} }))),
			link("devices", "LaptopIcon", hrefOf(AppRoute.SecurityDevices())),
		],
	},
	{
		id: "activity",
		title: "Activity",
		items: [
			link("auditLog", "HistoryIcon", hrefOf(AppRoute.SecurityAuditLog({ search: {} }))),
			link("detections", "RadarIcon", hrefOf(AppRoute.SecurityDetections())),
		],
	},
]

export const CODE_TABS: ReadonlyArray<{ tab: CodeTab; label: string; icon: IconName; href: string }> = [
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

export const DESCRIPTION = {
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
	auditLog: `Who changed what, and what was refused, in ${BRAND.name} and your connected platforms. Visible to roles that read the audit log.`,
	detections:
		"A detection opens an alert incident when enough matching audit events arrive within its window.",
} satisfies Record<SecuritySource, string>

/** A four-tile stat rail keeps two columns until the page is wide enough for four. */
export const NARROW_TWO_COLUMNS = "md:grid-cols-2 xl:grid-cols-4 md:divide-y xl:divide-y-0"

/** A table column phones drop; what they still need from it rides in the row's first cell. */
export const WIDE_COLUMN = "hidden sm:table-cell"

/** A column only a wide screen has room for beside the rail. */
export const ROOMY_COLUMN = "hidden min-[1680px]:table-cell"
