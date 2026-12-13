// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Devices page's states and notices (Effect UI): on-ramp, waiting, refused, sync trouble, sources, totals. */
import type { DeviceSource } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import type { IntegrationBrand } from "../../../kit/integration-empty"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import {
	brandOf,
	criticalCount,
	DEVICE_SOURCE_BRANDS,
	type DeviceSourceBrand,
	type Devices,
	devicesLabel,
	deviceTotal,
	hasScores,
	knownExploitedCount,
	sourceLabelOf,
} from "./derive"

type H<M> = Html.H<M>
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** A link that opens the source's own app in a new tab. */
export const EXTERNAL = { target: "_blank", rel: "noopener noreferrer" } as const

const connectButton = <M>(h: H<M>, brand: DeviceSourceBrand) =>
	LinkButton(h, { href: brand.connectHref }, [
		`Connect ${brand.name}`,
		Icon(h, "ArrowRightIcon", { size: 14 }),
	])

/** Not any one source's mark: the card offers every device source Maple reads. */
const DEVICES_MEDIA: IntegrationBrand = {
	icon: "LaptopIcon",
	accent: "var(--muted-foreground)",
	iconClassName: "text-foreground",
}

/** The on-ramp: what the page shows, then one connect card per device source Maple reads. */
export const NotConnected = <M>(h: H<M>) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, [
			{
				label: "Policies",
				title: "Failing device policies",
				description:
					"Each policy your devices fail, critical first, with the group of devices it applies to and the devices that fail it.",
			},
			{
				label: "Vulnerabilities",
				title: "Vulnerable software",
				description:
					"CVEs in the software installed on your devices, and the version that fixes each.",
			},
			{
				label: "Audit log",
				title: "Device admin activity",
				description: "Who changed what in your device management tool, beside Maple's own audit log.",
			},
		]),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, DEVICES_MEDIA),
			IntegrationEmptyHint(h, [
				"Connect the tool that manages your devices. Maple reads it with a read-only token, and devices show here within a few minutes.",
			]),
			HStack(h, { gap: "2", wrap: true, justify: "center" }).children(
				...Arr.map(Rec.values(DEVICE_SOURCE_BRANDS), (brand) => connectButton(h, brand)),
			),
		),
	)

const DashedEmpty = <M>(h: H<M>, icon: IconName, title: string, description: string) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, icon)),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
	)

export const Forbidden = <M>(h: H<M>) =>
	DashedEmpty(
		h,
		"LockIcon",
		"Security is visible to org admins and engineers only",
		"Device findings name your team's machines and what is wrong with them, so only admins and engineers can open Security. Ask an admin of this organization for access.",
	)

const PENDING_DESCRIPTION =
	"Maple reads a source within about five minutes of connecting, then every hour. Failing policies and vulnerable software show here once the first sync is done."

export const FirstSyncPending = <M>(h: H<M>) =>
	DashedEmpty(h, "HistoryIcon", "Waiting for the first sync", PENDING_DESCRIPTION)

/** With another source already synced, a pending one is a line, not the whole page. */
export const PendingNotice = <M>(h: H<M>, source: DeviceSource) =>
	Alert(h, { variant: "info", size: "sm" }).children(
		Icon(h, "HistoryIcon"),
		AlertTitle(h).children(`Waiting for the first sync of ${sourceLabelOf(source)}`),
		AlertDescription(h).children(PENDING_DESCRIPTION),
	)

/** " for Acme EU" when more than one source is connected, so a notice says which one. */
const whichSource = (source: DeviceSource, many: boolean): string =>
	many ? ` for ${sourceLabelOf(source)}` : ""

const AuthFailedNotice = <M>(h: H<M>, source: DeviceSource, many: boolean) => {
	const brand = brandOf(source.kind)
	return Alert(h, { variant: "crit", size: "sm" }).children(
		Icon(h, "LockIcon"),
		AlertTitle(h).children(
			`${brand.name} rejected the saved ${brand.credential}${whichSource(source, many)}`,
		),
		AlertDescription(h).children(
			source.syncedAt !== null
				? "Syncing is paused, so what shows here is from the last sync. "
				: `Nothing syncs until a new ${brand.credential} is saved. `,
			TextLink(h, { href: brand.connectHref }).children(`Save a new ${brand.credential}`),
		),
	)
}

/** A failed sync; before any sync succeeded there is nothing older to show. */
const SyncErrorNotice = <M>(h: H<M>, source: DeviceSource, error: string, many: boolean) => {
	const hasSynced = source.syncedAt !== null
	return Alert(h, { variant: "warn", size: "sm" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children(
			`${hasSynced ? "The last sync failed" : "The first sync failed"}${whichSource(source, many)}`,
		),
		AlertDescription(h).children(
			hasSynced
				? `${error} Showing what the last good sync found; Maple retries on its own.`
				: `${error} Maple retries on its own.`,
		),
	)
}

/** What went wrong with a source's sync, if anything. */
export const sourceNotices = <M>(
	h: H<M>,
	sources: ReadonlyArray<DeviceSource>,
): ReadonlyArray<View.Content<M>> => {
	const many = sources.length > 1
	return Arr.flatMap(sources, (source) =>
		source.authFailed
			? [AuthFailedNotice(h, source, many)]
			: source.error !== null
				? [SyncErrorNotice(h, source, source.error, many)]
				: [],
	)
}

/** The source's account, linking to it, its devices and how long ago it was read. */
const SourceLine = <M>(h: H<M>, source: DeviceSource, clock: Clock) =>
	HStack(h, { gap: "1.5", align: "center", wrap: true }).children(
		// With no account name the brand is the link; with one, the brand leads it.
		...(source.label === null
			? []
			: [Typography(h, { size: "xs", tone: "muted" }).children(brandOf(source.kind).name)]),
		Typography(h, { size: "xs", weight: "medium" }).children(
			TextLink(h, { href: source.url, tone: "inherit" })
				.attrs(EXTERNAL)
				.children(sourceLabelOf(source)),
		),
		...(source.deviceCount === null
			? []
			: [
					Typography(h, { size: "xs", tone: "muted" }).children(
						`· ${devicesLabel(source.deviceCount)}`,
					),
				]),
		...(source.syncedAt === null
			? []
			: [
					Typography(h, { size: "xs", tone: "muted" }).children(
						"· ",
						RelativeTime(h, { value: source.syncedAt, ...clock, prefix: "synced" }),
					),
				]),
	)

export const SourceLines = <M>(h: H<M>, sources: ReadonlyArray<DeviceSource>, clock: Clock) =>
	VStack(h, { gap: "1" }).children(
		...Arr.map(sources, (source) =>
			h.div.key(`${source.kind}:${source.connectionId}`).children(SourceLine(h, source, clock)),
		),
	)

/** The source a finding came from, shown only when more than one is connected. */
export const sourceTag = <M>(h: H<M>, tag: string | null): ReadonlyArray<View.Content<M>> =>
	tag === null ? [] : [Badge(h, { variant: "meta", size: "sm" }).children(tag)]

export const Summary = <M>(h: H<M>, devices: Devices) => {
	const enrolled = deviceTotal(devices.sources)
	const scored = hasScores(devices.vulnerabilities)
	const critical = criticalCount(devices.policies)
	const exploited = knownExploitedCount(devices.sources)
	const cves = Num.sum(devices.vulnerabilities.length, devices.moreVulnerabilities)
	return StatRail(h, { columns: scored ? 5 : 4, className: "grid-cols-2" }).children(
		StatRailItem(h, {
			eyebrow: "Enrolled devices",
			value: enrolled === null ? "Not counted" : formatNumber(enrolled),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Failing policies",
			value: formatNumber(devices.policies.length),
			tone: devices.policies.length > 0 ? "warn" : "neutral",
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Critical policies failing",
			value: formatNumber(critical),
			tone: critical > 0 ? "crit" : "neutral",
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Vulnerabilities",
			value: formatNumber(cves),
			tone: cves > 0 ? "warn" : "neutral",
			subline: "CVEs on enrolled devices",
			compact: true,
		}),
		...(scored
			? [
					StatRailItem(h, {
						eyebrow: "Known exploited",
						eyebrowTooltip: "On CISA's list of vulnerabilities attackers use in the wild.",
						value: formatNumber(exploited),
						tone: exploited > 0 ? "crit" : "neutral",
						compact: true,
					}),
				]
			: []),
	)
}
