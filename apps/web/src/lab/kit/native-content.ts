// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/lab/kit/content`: the Effect UI kit's page chrome, marks, conversation pieces and truncation. */
import { Html } from "@effect/ui/html"
import {
	Breadcrumb,
	BreadcrumbEllipsis,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@maple/views/kit/Breadcrumb"
import { Bubble, BubbleContent } from "@maple/views/kit/Bubble"
import { Button } from "@maple/views/kit/Button"
import { AvatarFallback } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Marker, MarkerContent, MarkerIcon } from "@maple/views/kit/Marker"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { PageHeader, PageHeaderActions, PageLayoutRoot } from "@maple/views/kit/PageLayout"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { Spinner } from "@maple/views/kit/Spinner"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Trace, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@maple/views/kit/Trace"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Array as Arr, Schema } from "effect"
import { KitPage, KitRow, KitSection } from "./native-layout"

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
const LONG_URL =
	"https://api.maple.dev/v1/organizations/org_2f9a/dashboards/checkout-latency/widgets/p95-by-route"
const BUBBLE_VARIANTS = [
	"default",
	"secondary",
	"muted",
	"tinted",
	"outline",
	"ghost",
	"destructive",
] as const
const TRANSPARENT_LOGO = `data:image/svg+xml,${encodeURIComponent(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="9" fill="currentColor"/></svg>',
)}`

const Message = Schema.Literals(["noop"])
type H = Html.H<typeof Message.Type>
const NOOP: typeof Message.Type = "noop"

const PageLayoutHeader = (h: H) =>
	// Padded like the shell's page area, and a `page` container so the actions sit beside the title.
	h.div
		.class("@container/page overflow-hidden rounded-md border p-4")
		.children(
			PageLayoutRoot(h).children(
				PageHeader(
					h,
					{ title: "Services", description: "Every service that sent spans in this window." },
					[
						PageHeaderActions(h).children(
							Button(h, { variant: "outline", size: "sm" }, ["Export"]),
						),
					],
				),
			),
		)

const Breadcrumbs = (h: H) => [
	KitRow(h, undefined, [
		Eyebrow(h, {}, ["Default eyebrow"]),
		Eyebrow(h, { variant: "label" }, ["Label eyebrow"]),
	]),
	Breadcrumb(h).children(
		BreadcrumbList(h).children(
			BreadcrumbItem(h).children(BreadcrumbLink(h, { href: "#dashboards" }).children("Dashboards")),
			BreadcrumbSeparator(h),
			BreadcrumbItem(h).children(BreadcrumbEllipsis(h)),
			BreadcrumbSeparator(h),
			BreadcrumbItem(h).children(BreadcrumbPage(h).children("Checkout latency")),
		),
	),
]

const Marks = (h: H) => [
	KitRow(h, undefined, [
		AvatarFallback(h, {}, "DM"),
		AvatarFallback(h, { className: "size-6" }, "AB"),
		// A logo with transparent pixels: the initials must not show through once it loads.
		AvatarFallback(h, { imageUrl: TRANSPARENT_LOGO, imageLabel: "Logo" }, "TL"),
		Spinner(h),
		Spinner(h, "size-6"),
	]),
	h.div
		.class("flex max-w-md flex-col gap-3")
		.children(
			Marker(h).children(
				MarkerIcon(h).children(Icon(h, "BellIcon")),
				MarkerContent(h).children("Alert fired at 12:00 UTC"),
			),
			Marker(h, { variant: "separator" }).children(MarkerContent(h).children("Yesterday")),
			Marker(h, { variant: "border" }).children(MarkerContent(h).children("Border marker")),
		),
]

const Bubbles = (h: H) =>
	KitRow(
		h,
		undefined,
		Arr.map(BUBBLE_VARIANTS, (variant) =>
			Bubble(h, { variant }).children(BubbleContent(h, "rounded-lg").children(variant)),
		),
	)

const Traces = (h: H) =>
	Trace(h, "max-w-md").children(
		TraceLine(h).children(
			TraceIcon(h).children(Icon(h, "CheckIcon")),
			TraceTitle(h).children("Searched traces"),
			TraceDescription(h).children("service.name = payment-svc"),
		),
		TraceLine(h, { status: "error" }).children(
			TraceIcon(h).children(Icon(h, "MagnifierIcon")),
			TraceTitle(h).children("Read logs"),
			TraceDescription(h).children("query timed out"),
		),
		TraceLine(h, { status: "pending" }).children(TraceIcon(h), TraceTitle(h).children("Group by route")),
	)

const Truncation = (h: H) =>
	h.div.class("flex max-w-sm flex-col gap-2 text-sm").children(
		TruncatedId(h, { value: TRACE_ID, kind: "trace" }),
		TruncatedId(h, {
			value: TRACE_ID,
			kind: "trace",
			ellipsis: true,
			copy: { status: "idle", onClick: NOOP },
		}),
		TruncatedText(h, { text: LONG_URL, mono: true }),
		MiddleTruncate(h, { text: LONG_URL, tail: 18, mono: true }),
	)

const ids = (stem: string) => ({
	control: `${stem}-control`,
	label: `${stem}-label`,
	description: `${stem}-description`,
})

const SettingRows = (h: H) =>
	h.div.class("flex max-w-xl flex-col gap-3").children(
		SettingRow(h, {
			ids: ids("kit-digest"),
			label: "Weekly digest",
			description: "A summary of incidents every Monday.",
			filled: true,
			control: SwitchControl(h, {
				id: "kit-digest-switch",
				inputId: "kit-digest-control",
				labelledBy: "kit-digest-label",
				describedBy: "kit-digest-description",
				isChecked: true,
				isFilled: true,
			}),
		}),
		SettingRow(h, {
			ids: ids("kit-framed"),
			label: "Framed, active",
			description: "Framed setting row.",
			framed: true,
			active: true,
			control: SwitchControl(h, {
				id: "kit-framed-switch",
				inputId: "kit-framed-control",
				labelledBy: "kit-framed-label",
				describedBy: "kit-framed-description",
				isChecked: false,
			}),
		}),
		SettingRow(h, {
			ids: ids("kit-disabled"),
			label: "Disabled",
			disabled: true,
			control: SwitchControl(h, {
				id: "kit-disabled-switch",
				inputId: "kit-disabled-control",
				labelledBy: "kit-disabled-label",
				isChecked: false,
				isDisabled: true,
			}),
		}),
	)

export const KitContent = Html.component({
	name: "KitContentLab",
	model: Schema.Struct({}),
	message: Message,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		KitPage(
			h,
			{
				title: "Kit: content",
				description: "Page chrome, marks, conversation pieces and truncation from the Effect UI kit.",
			},
			[
				KitSection(h, "Page layout header", [PageLayoutHeader(h)]),
				KitSection(h, "Eyebrow and breadcrumb", Breadcrumbs(h)),
				KitSection(h, "Avatar, spinner, marker", Marks(h)),
				KitSection(h, "Bubble", [Bubbles(h)]),
				KitSection(h, "Trace", [Traces(h)]),
				KitSection(h, "Truncation", [Truncation(h)]),
				KitSection(h, "Setting row", [SettingRows(h)]),
			],
		),
})
