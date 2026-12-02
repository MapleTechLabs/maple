// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Devices page's failing policies (Effect UI): a row per policy that opens on its failing devices. */
import type { DevicePolicyFinding } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { osName } from "../../../../page/kit/platform-label"
import { ExpandChevron } from "../../../kit/AuditMarks"
import { PlatformLabel } from "../../../kit/InfraRowParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { WIDE_COLUMN } from "../sources"
import {
	ALL_PLATFORMS,
	appliesToLabel,
	brandOf,
	type Devices,
	failingLabel,
	noFailingPoliciesText,
	platformLabel,
	platformName,
	platformsOf,
	policyKeyOf,
	sourceTagOf,
} from "./derive"
import { DevicesMessage as Msg } from "./messages"
import { EXTERNAL, sourceTag } from "./view-notices"

type H = Html.H<Msg>

const POLICY_COLUMNS = 5

const FailingDevices = (h: H, policy: DevicePolicyFinding) =>
	// Empty when the sync sampled no names for this policy (it samples the first hundred).
	policy.failingDevices.length === 0
		? Typography(h, { size: "xs", tone: "muted" }).children(
				`Maple has no device names for this policy. ${brandOf(policy.source).name} lists them.`,
			)
		: HStack(h, { gap: "3", wrap: true, as: "ul" })
				.attr("aria-label", `Devices failing ${policy.name}`)
				.children(
					...Arr.map(policy.failingDevices, (device) =>
						h.li
							.key(device.id)
							.children(
								Typography(h, { size: "xs" }).children(
									TextLink(h, { href: device.url }).attrs(EXTERNAL).children(device.name),
									...(device.platform === null
										? []
										: [
												Typography(h, { tone: "muted" }).children(
													` ${platformLabel(device.platform)}`,
												),
											]),
								),
							),
					),
				)

const PolicyDetail = (h: H, policy: DevicePolicyFinding) =>
	VStack(h, { gap: "3", className: "px-4 py-3 sm:pl-9" }).children(
		...(policy.description === null
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(policy.description)]),
		...(policy.resolution === null
			? []
			: [
					VStack(h, { gap: "1" }).children(
						Eyebrow(h, { variant: "label" }, ["How to fix"]),
						Typography(h, { size: "xs", as: "p", className: "whitespace-pre-line" }).children(
							policy.resolution,
						),
					),
				]),
		VStack(h, { gap: "1.5" }).children(
			Eyebrow(h, { variant: "label" }, [
				policy.failingDevices.length > 0 && policy.failingDevices.length < policy.failingDeviceCount
					? `Failing devices, ${policy.failingDevices.length} of ${formatNumber(policy.failingDeviceCount)}`
					: "Failing devices",
			]),
			FailingDevices(h, policy),
		),
		Typography(h, { size: "xs" }).children(
			TextLink(h, { href: policy.url })
				.attrs(EXTERNAL)
				.children(`Open the policy in ${brandOf(policy.source).name}`),
		),
	)

/** The platforms a policy runs on, each as its mark beside its name. */
const PlatformsCell = (h: H, platform: string | null) => {
	const platforms = platformsOf(platform)
	return Typography(h, { size: "xs", as: "span" }).children(
		platforms.length === 0
			? ALL_PLATFORMS
			: HStack(h, { gap: "3", as: "span", inline: true }).children(
					...Arr.map(platforms, (name) =>
						osName(name) === undefined ? platformName(name) : PlatformLabel(h, "os", name),
					),
				),
	)
}

const policyRows = (
	h: H,
	policy: DevicePolicyFinding,
	isExpanded: boolean,
	tag: string | null,
): ReadonlyArray<View.Content<Msg>> => {
	const key = policyKeyOf(policy)
	const detailId = `device-policy-${policy.connectionId}-${policy.policyId}`
	// The label replaces the row's content for a screen reader, so it carries what the row shows.
	const label = Arr.join(
		[
			`${isExpanded ? "Hide" : "Show"} failing devices: ${policy.name}`,
			...(policy.critical ? ["critical"] : []),
			...(tag === null ? [] : [tag]),
			appliesToLabel(policy),
			failingLabel(policy),
			platformLabel(policy.platform),
		],
		", ",
	)
	const row = TableRow(h, isExpanded ? "bg-surface-faint" : undefined)
		.key(key)
		.children(
			TableCell(h, "p-0 whitespace-normal").children(
				Pressable(h, {
					label,
					className:
						"focus-visible:ring-ring flex min-h-10 w-full items-center gap-2 px-2.5 py-2 text-left focus-visible:ring-1 focus-visible:outline-none focus-visible:ring-inset",
				})
					.attrs({ "aria-expanded": isExpanded ? "true" : "false", "aria-controls": detailId })
					.on("click", Msg.ToggledPolicy({ key }))
					.children(
						ExpandChevron(h, isExpanded),
						VStack(h, { shrink: true }).children(
							HStack(h, { gap: "2", align: "center", wrap: true }).children(
								Typography(h, { weight: "medium", className: "whitespace-normal" }).children(
									policy.name,
								),
								...(policy.critical
									? [Badge(h, { variant: "crit", size: "sm" }).children("Critical")]
									: []),
								...sourceTag(h, tag),
							),
							// A phone has only the Policy column: the others ride under the name.
							Typography(h, { size: "2xs", tone: "muted", className: "sm:hidden" }).children(
								`${appliesToLabel(policy)} · ${failingLabel(policy)} · ${platformLabel(policy.platform)}`,
							),
						),
					),
			),
			TableCell(h, `${WIDE_COLUMN} whitespace-normal`).children(
				Typography(h, { size: "xs", tone: policy.groupName === null ? "muted" : undefined }).children(
					appliesToLabel(policy),
				),
			),
			TableCell(h, `${WIDE_COLUMN} whitespace-nowrap`).children(
				Typography(h, { size: "xs", numeric: true }).children(failingLabel(policy)),
			),
			TableCell(h, `${WIDE_COLUMN} whitespace-nowrap`).children(PlatformsCell(h, policy.platform)),
			TableCell(h, `${WIDE_COLUMN} text-right`).children(
				Typography(h, { size: "xs" }).children(
					TextLink(h, { href: policy.url })
						.attrs(EXTERNAL)
						.children(`Open in ${brandOf(policy.source).name}`),
				),
			),
		)
	return isExpanded
		? [
				row,
				TableRow(h, "bg-surface-faint hover:bg-surface-faint active:bg-surface-faint")
					.key(`${key}:detail`)
					.id(detailId)
					.children(
						TableCell(h, "p-0 whitespace-normal")
							.attr("colspan", String(POLICY_COLUMNS))
							.children(PolicyDetail(h, policy)),
					),
			]
		: [row]
}

export const QuietEmpty = <M>(h: Html.H<M>, title: string, description: string) =>
	Empty(h, "py-10").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ShieldCheckIcon")),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
	)

export const PoliciesSection = (h: H, expanded: ReadonlyArray<string>, devices: Devices) => {
	const { policies, sources } = devices
	return VStack(h, { gap: "3" }).children(
		SectionHeading(h, { title: "Failing policies", count: formatNumber(policies.length) }),
		Panel(h, { className: "overflow-hidden" }).children(
			policies.length === 0
				? QuietEmpty(h, "No failing policies", noFailingPoliciesText(sources))
				: Table(h, { ariaLabel: "Failing policies" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Policy"]),
								TableHead(h, ["Applies to"], WIDE_COLUMN),
								TableHead(h, ["Failing"], WIDE_COLUMN),
								TableHead(h, ["Platform"], WIDE_COLUMN),
								TableHead(h, [""], WIDE_COLUMN),
							),
						),
						TableBody(h).children(
							...Arr.flatMap(policies, (policy) =>
								policyRows(
									h,
									policy,
									Arr.contains(expanded, policyKeyOf(policy)),
									sourceTagOf(sources, policy),
								),
							),
						),
					),
		),
	)
}
