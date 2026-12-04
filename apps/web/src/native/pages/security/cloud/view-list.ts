// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloud list's pieces (Effect UI): the filters, the severity rail and the findings table. */
import {
	CLOUD_FINDING_SEVERITIES,
	type CloudFindingSeverity,
	CloudFindingStatus,
	type CloudProvider,
	CloudProvider as CloudProviderSchema,
} from "@maple/domain/cloud-security"
import type { CloudFinding } from "@maple/domain/http"
import type { Tone } from "@maple/ui/lib/tone"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import type { View } from "effect/ui"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { severityOptionDot } from "../../../kit/IssueTriage"
import { ProviderMark } from "../AuditBrands"
import { providerBrand } from "../../../model/kit/providers"
import { PanelToolbar } from "../../../kit/PanelToolbar"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import {
	accountsOf,
	affectedSummary,
	findingHref,
	isFiltered,
	type Overview,
	PROVIDER_LABEL,
	providersOf,
	regionsOf,
	resourceLabel,
	type Search,
	SEVERITY_LABEL,
	sourcesFor,
	sourceTitle,
	STATUS_LABEL,
} from "./derive"
import { CloudMessage as Message, type SelectFilter } from "./messages"
import { CloudSeverityBadge } from "./parts"

type H = Html.H<Message>
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

const SEVERITY_TONE = {
	critical: "crit",
	high: "crit",
	medium: "warn",
	low: "neutral",
	info: "neutral",
} as const satisfies Record<CloudFindingSeverity, Tone>

const filterSelect = (
	h: H,
	filter: SelectFilter,
	name: string,
	value: string | undefined,
	all: string,
	options: ReadonlyArray<readonly [string, string]>,
	optionIcon?: (value: string) => View.Content<Message> | undefined,
) =>
	SelectControl(h, {
		id: `cloud-findings-filter-${filter}`,
		optionIcon,
		size: "sm",
		value: value ?? "",
		ariaLabel: name,
		entries: [
			...(all === "" ? [] : [selectOption("", all)]),
			...Arr.map(options, ([option, label]) => selectOption(option, label)),
		],
		onChange: (next) => Message.ChangedFilter({ filter, value: next }),
	})

export const Toolbar = (h: H, search: Search, searchText: string, overview: Overview) =>
	PanelToolbar(h).children(
		filterSelect(
			h,
			"status",
			"Status",
			search.status ?? "active",
			"",
			Arr.map(CloudFindingStatus.literals, (status) => [status, STATUS_LABEL[status]] as const),
		),
		filterSelect(
			h,
			"severity",
			"Severity",
			search.severity,
			"All severities",
			Arr.map(CLOUD_FINDING_SEVERITIES, (severity) => [severity, SEVERITY_LABEL[severity]] as const),
			(value) =>
				value === "info"
					? StatusDot(h, { tone: "neutral", size: "lg" })
					: severityOptionDot(h, value),
		),
		// Offered once two clouds are connected, or while the URL already filters by one.
		...(providersOf(overview).length > 1 || search.provider !== undefined
			? [
					filterSelect(
						h,
						"provider",
						"Cloud",
						search.provider,
						"All clouds",
						Arr.map(
							CloudProviderSchema.literals,
							(provider) => [provider, PROVIDER_LABEL[provider]] as const,
						),
						(value) => (value === "" ? undefined : ProviderMark(h, value)),
					),
				]
			: []),
		filterSelect(
			h,
			"source",
			"Source",
			search.source,
			"All sources",
			Arr.map(sourcesFor(search.provider), (source) => [source, sourceTitle(source)] as const),
		),
		...(accountsOf(overview).length > 1
			? [
					filterSelect(
						h,
						"account",
						"Account",
						search.account,
						"All accounts",
						Arr.map(accountsOf(overview), (account) => [account, account] as const),
					),
				]
			: []),
		filterSelect(
			h,
			"region",
			"Location",
			search.region,
			"All locations",
			Arr.map(regionsOf(overview), (region) => [region, region] as const),
		),
		CompactSearchInput(h, {
			value: searchText,
			placeholder: "Title, type or resource, then Enter",
			ariaLabel: "Search findings",
			onInput: (value) => Message.ChangedSearchText({ value }),
			onClear: Message.ClearedSearch(),
			onEnter: Message.SubmittedSearch(),
			className: "w-64",
		}),
		...(isFiltered(search)
			? [
					Button(h, { variant: "ghost", size: "sm" }, ["Clear filters"]).on(
						"click",
						Message.ClickedClearFilters(),
					),
				]
			: []),
	)

/** Active findings by severity; a tile filters the list to its severity. */
export const SeverityRail = (h: H, search: Search, overview: Overview) =>
	StatRail(h, { columns: 5, className: "grid-cols-2 md:grid-cols-5" }).children(
		...Arr.map(CLOUD_FINDING_SEVERITIES, (severity) => {
			const count = overview.summary.bySeverity[severity]
			const isSelected = search.severity === severity
			return StatRailItem(h, {
				eyebrow: SEVERITY_LABEL[severity],
				value: String(count),
				tone: count > 0 ? SEVERITY_TONE[severity] : "neutral",
				compact: true,
				subline: "active",
				onSelect: Message.ChangedFilter({ filter: "severity", value: isSelected ? "" : severity }),
				isSelected,
				ariaLabel: `${count} active ${SEVERITY_LABEL[severity]} findings${isSelected ? ", filtered" : ""}`,
			})
		}),
	)

/** The cloud's mark and name, small, for a row. */
const providerLabel = (h: H, provider: CloudProvider) => {
	const brand = providerBrand(provider)
	return HStack(h, { gap: "1", align: "center" }).children(
		Icon(h, brand.icon, { size: 12, className: brand.iconClassName ?? "" }),
		Typography(h, { size: "xs" }).children(PROVIDER_LABEL[provider]),
	)
}

const affectedCell = (h: H, finding: CloudFinding, isMatched: boolean) => {
	const summary = affectedSummary(finding)
	return summary === null
		? Typography(h, { size: "xs", tone: "muted" }).children(isMatched ? "No telemetry" : "Not checked")
		: TruncatedText(h, { text: summary, tooltip: "overflow", className: typographyClass({ size: "xs" }) })
}

const findingRow = (h: H, finding: CloudFinding, clock: Clock, isMatched: boolean) => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	return TableRow(h)
		.key(`${finding.connectionId}:${finding.region}:${finding.source}:${finding.findingId}`)
		.children(
			TableCell(h, "w-24").children(CloudSeverityBadge(h, finding.severity)),
			TableCell(h, "max-w-44 sm:max-w-72").children(
				VStack(h, { shrink: true }).children(
					Typography(h, { weight: "medium", truncate: true, as: "div" }).children(
						TextLink(h, {
							href: findingHref(finding),
							tone: "inherit",
							className: "block truncate",
						}).children(finding.title),
					),
					TruncatedText(h, {
						text: finding.type,
						mono: true,
						tooltip: "overflow",
						className: small,
					}),
					h.span.class("sm:hidden").children(
						TruncatedText(h, {
							text: resourceLabel(finding),
							mono: true,
							className: small,
						}),
						affectedCell(h, finding, isMatched),
					),
				),
			),
			TableCell(h, `max-w-48 ${WIDE_COLUMN}`).children(
				TruncatedText(h, {
					text: resourceLabel(finding),
					mono: true,
					tooltip: "overflow",
					className: typographyClass({ size: "xs" }),
				}),
			),
			TableCell(h, `max-w-56 ${WIDE_COLUMN}`).children(affectedCell(h, finding, isMatched)),
			TableCell(h, ROOMY_COLUMN).children(
				VStack(h).children(
					providerLabel(h, finding.provider),
					Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
						`${finding.accountId} · ${finding.region}`,
					),
				),
			),
			TableCell(h, ROOMY_COLUMN).children(
				Typography(h, { size: "xs" }).children(sourceTitle(finding.source)),
			),
			TableCell(h, WIDE_COLUMN).children(
				RelativeTime(h, {
					value: finding.lastSeenAt,
					...clock,
					variant: "short",
					className: typographyClass({
						size: "xs",
						tone: "muted",
						className: "whitespace-nowrap",
					}),
				}),
			),
		)
}

export const FindingsTable = (
	h: H,
	findings: ReadonlyArray<CloudFinding>,
	clock: Clock,
	isMatched: boolean,
) =>
	Table(h, { ariaLabel: "Cloud findings" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Severity"], "w-24"),
				TableHead(h, ["Finding"]),
				TableHead(h, ["Resource"], WIDE_COLUMN),
				TableHead(h, ["Affected services"], WIDE_COLUMN),
				TableHead(h, ["Cloud / location"], ROOMY_COLUMN),
				TableHead(h, ["Source"], ROOMY_COLUMN),
				TableHead(h, ["Last seen"], WIDE_COLUMN),
			),
		),
		TableBody(h).children(...Arr.map(findings, (finding) => findingRow(h, finding, clock, isMatched))),
	)
