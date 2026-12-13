// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Devices page's vulnerable software (Effect UI): a row per CVE with the software it is in. */
import type { DeviceVulnerabilityFinding } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { Badge } from "@maple/views/kit/Display"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { SectionHeading } from "../../../kit/SectionHeading"
import { WIDE_COLUMN } from "../sources"
import {
	brandOf,
	cvssTone,
	type Devices,
	devicesLabel,
	hasScores,
	moreVulnerabilitiesBySource,
	softwareLabel,
	sourceTagOf,
	unscoredKinds,
} from "./derive"
import type { DevicesMessage as Msg } from "./messages"
import { EXTERNAL, sourceTag } from "./view-notices"
import { QuietEmpty } from "./view-policies"

type H = Html.H<Msg>

const SCORE_TONE = { crit: "error", warn: "warning", neutral: "foreground" } as const

const SoftwareLines = (h: H, vulnerability: DeviceVulnerabilityFinding) =>
	VStack(h, { gap: "0.5", as: "ul" })
		.attr("aria-label", `Software affected by ${vulnerability.cve}`)
		.children(
			...Arr.map(vulnerability.software, (software) =>
				h.li
					.key(`${software.packageSource ?? ""}:${software.name}@${software.version}`)
					.children(
						Typography(h, { size: "xs" }).children(
							Typography(h, { mono: true }).children(softwareLabel(software)),
							Typography(h, { tone: "muted" }).children(
								` · ${devicesLabel(software.deviceCount)}`,
								...(software.resolvedInVersion === null
									? []
									: [` · fixed in ${software.resolvedInVersion}`]),
							),
						),
					),
			),
		)

const ScoreCell = (h: H, vulnerability: DeviceVulnerabilityFinding) =>
	TableCell(h, "align-top").children(
		...(vulnerability.cvssScore === null
			? []
			: [
					VStack(h).children(
						Typography(h, {
							size: "xs",
							weight: "medium",
							numeric: true,
							tone: SCORE_TONE[cvssTone(vulnerability.cvssScore)],
						}).children(vulnerability.cvssScore.toFixed(1)),
						...(vulnerability.epssProbability === null
							? []
							: [
									Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
										`EPSS ${Num.multiply(vulnerability.epssProbability, 100).toFixed(1)}%`,
									),
								]),
					),
				]),
	)

const VulnerabilityRow = (
	h: H,
	vulnerability: DeviceVulnerabilityFinding,
	scored: boolean,
	tag: string | null,
) =>
	TableRow(h)
		.key(`${vulnerability.source}:${vulnerability.connectionId}:${vulnerability.cve}`)
		.children(
			TableCell(h, "whitespace-normal align-top").children(
				VStack(h, { gap: "1", shrink: true }).children(
					HStack(h, { gap: "2", align: "center", wrap: true }).children(
						Typography(h, { size: "xs", weight: "medium" }).children(
							TextLink(h, { href: vulnerability.url, isMono: true })
								.attrs(EXTERNAL)
								.children(vulnerability.cve),
						),
						...(vulnerability.knownExploited === true
							? [Badge(h, { variant: "crit", size: "sm" }).children("Known exploited")]
							: []),
						...sourceTag(h, tag),
						...(vulnerability.detailsLink === null
							? []
							: [
									Typography(h, { size: "xs", tone: "muted" }).children(
										TextLink(h, { href: vulnerability.detailsLink, tone: "inherit" })
											.attrs({
												...EXTERNAL,
												"aria-label": `Details of ${vulnerability.cve}`,
											})
											.children("Details"),
									),
								]),
					),
					// A phone has no Devices or Software column: the software rides under the CVE.
					h.div.class("sm:hidden").children(SoftwareLines(h, vulnerability)),
				),
			),
			...(scored ? [ScoreCell(h, vulnerability)] : []),
			TableCell(h, `${WIDE_COLUMN} align-top`).children(
				Typography(h, { size: "xs", numeric: true }).children(
					formatNumber(vulnerability.deviceCount),
				),
			),
			TableCell(h, `${WIDE_COLUMN} whitespace-normal align-top`).children(
				SoftwareLines(h, vulnerability),
			),
		)

/** Why some or all CVEs carry no score, naming the sources that give none. */
const noScoresNote = (
	vulnerabilities: ReadonlyArray<DeviceVulnerabilityFinding>,
	scored: boolean,
): string | null => {
	const notes = Arr.map(unscoredKinds(vulnerabilities), (kind) => brandOf(kind).noScoresNote)
	if (notes.length === 0) return null
	return scored
		? `${Arr.join(notes, "; ")}, so their CVEs show no score.`
		: `${Arr.join(notes, "; ")}, so CVEs are ordered by how many devices they affect.`
}

export const VulnerabilitiesSection = (h: H, devices: Devices) => {
	const { vulnerabilities, moreVulnerabilities, sources } = devices
	const scored = hasScores(vulnerabilities)
	const note = noScoresNote(vulnerabilities, scored)
	return VStack(h, { gap: "3" }).children(
		SectionHeading(h, {
			title: "Vulnerable software",
			count: formatNumber(Num.sum(vulnerabilities.length, moreVulnerabilities)),
		}),
		Panel(h, { className: "overflow-hidden" }).children(
			vulnerabilities.length === 0
				? QuietEmpty(
						h,
						"No known vulnerable software",
						"Your device sources report no CVE in the software on your devices.",
					)
				: Table(h, { ariaLabel: "Vulnerabilities" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["CVE"]),
								...(scored ? [TableHead(h, ["CVSS"], "w-20")] : []),
								TableHead(h, ["Devices"], `${WIDE_COLUMN} w-20`),
								TableHead(h, ["Affected software"], WIDE_COLUMN),
							),
						),
						TableBody(h).children(
							...Arr.map(vulnerabilities, (vulnerability) =>
								VulnerabilityRow(
									h,
									vulnerability,
									scored,
									sourceTagOf(sources, vulnerability),
								),
							),
						),
					),
		),
		// Past the 500 listed per source, each source's own list has the rest.
		...Arr.map(moreVulnerabilitiesBySource(sources), (rest) =>
			Typography(h, { size: "xs", as: "p" })
				.key(`more:${rest.key}`)
				.children(
					rest.href === null
						? Typography(h, { tone: "muted" }).children(
								`+${formatNumber(rest.count)} more from ${rest.name} not listed`,
							)
						: TextLink(h, { href: rest.href })
								.attrs(EXTERNAL)
								.children(`+${formatNumber(rest.count)} more in ${rest.name}`),
				),
		),
		...(note === null || vulnerabilities.length === 0
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(note)]),
	)
}
