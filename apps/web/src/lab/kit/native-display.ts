// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/lab/kit/display`: the Effect UI kit's surfaces, data display and loading states. */
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "@maple/views/kit/Card"
import { Delta } from "@maple/views/kit/Delta"
import { Badge, Separator } from "@maple/views/kit/Display"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemMedia,
	ItemTitle,
} from "@maple/views/kit/Item"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { ListRow } from "@maple/views/kit/ListRow"
import { Meter, SegmentedBar } from "@maple/views/kit/Meter"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { KitPage, KitRow, KitSection } from "./native-layout"

const ALERT_VARIANTS = ["default", "info", "ok", "warn", "crit", "done"] as const
/** Each tone keeps its own glyph, so info and done read apart even where their hues sit close. */
const ALERT_ICONS = {
	default: "CircleInfoIcon",
	info: "CircleInfoIcon",
	ok: "CircleCheckIcon",
	warn: "CircleWarningIcon",
	crit: "CircleXmarkIcon",
	done: "RadioCheckedIcon",
} as const satisfies Record<(typeof ALERT_VARIANTS)[number], IconName>
const ROWS = [
	{ service: "checkout-svc", rps: "412", errors: "1.8%", p95: "238 ms" },
	{ service: "payment-svc", rps: "188", errors: "4.2%", p95: "612 ms" },
	{ service: "inventory-svc", rps: "96", errors: "0.1%", p95: "41 ms" },
]
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
const BARS = [3, 5, 4, 8, 6, 9, 12, 7, 5, 6, 10, 14, 11, 8, 6, 4]
// `retryable: false` keeps Try again a plain button, without the auto-retry Mount.
const LAB_FAILURE: LoadFailure = { ...toLoadFailure("boom"), recovery: "retry", retryable: false }
const LONG_TOKEN_FAILURE: LoadFailure = {
	...LAB_FAILURE,
	code: "local_query_failed",
	message: `Local query failed (500): {"error":"Code: 60. DB::Exception: Unknown table expression identifier 'traces'","trace":"${TRACE_ID}${TRACE_ID}${TRACE_ID}"}`,
}

const Message = Schema.Literals(["noop"])
type H = Html.H<typeof Message.Type>
const NOOP: typeof Message.Type = "noop"

const CardAndPanel = (h: H) =>
	h.div.class("grid grid-cols-2 gap-6").children(
		Card(h).children(
			CardHeader(h).children(
				CardTitle(h).children("Ingest volume"),
				CardDescription(h).children("Spans received in the current billing cycle."),
			),
			CardPanel(h).children(StatFigure(h, { value: "12.4M", unit: "spans", size: "lg" })),
			CardFooter(h).children(Button(h, { variant: "outline", size: "sm" }, ["View usage"])),
		),
		Panel(h).children(
			PanelHeader(h, {
				title: "Top services",
				scope: Badge(h, { variant: "meta" }).children("production"),
				action: Button(h, { variant: "ghost", size: "xs" }, ["All"]),
			}),
			PanelBody(h).children(
				...Arr.map(ROWS, (row) =>
					ListRow(h, {
						divided: true,
						title: row.service,
						meta: `${row.rps} req/s`,
						trailing: Delta(h, { ratio: 0.12 }),
					}),
				),
			),
		),
	)

const Alerts = (h: H) =>
	h.div
		.class("grid grid-cols-2 gap-3")
		.children(
			...Arr.map(ALERT_VARIANTS, (variant) =>
				Alert(h, { variant }).children(
					Icon(h, ALERT_ICONS[variant]),
					AlertTitle(h).children("Alert ", variant),
					AlertDescription(h).children("The ingest key was rotated 3 days ago."),
				),
			),
			Alert(h, { size: "sm", variant: "warn" }).children(
				Icon(h, "CircleInfoIcon"),
				AlertDescription(h).children("Small alert, one line."),
			),
		)

const Empties = (h: H) =>
	h.div
		.class("grid grid-cols-2 gap-6")
		.children(
			Empty(h, "rounded-md border border-dashed").children(
				EmptyHeader(h).children(
					EmptyMedia(h, { variant: "icon" }).children(Icon(h, "DatabaseIcon")),
					EmptyTitle(h).children("No traces yet"),
					EmptyDescription(h).children("Send spans from any OpenTelemetry SDK to see them here."),
				),
			),
			EmptyMessage(h, { dashed: true }).children("No dashboards match these filters"),
		)

const Items = (h: H) => [
	ItemGroup(h, "max-w-xl").children(
		Item(h, { variant: "outline" }).children(
			ItemMedia(h, { variant: "icon" }).children(Icon(h, "ServerIcon")),
			ItemContent(h).children(
				ItemTitle(h).children("api-gateway"),
				ItemDescription(h).children("3 instances, us-east-1"),
			),
			ItemActions(h).children(Button(h, { variant: "outline", size: "sm" }, ["Open"])),
		),
		Item(h, { variant: "muted", size: "sm" }).children(
			ItemContent(h).children(ItemTitle(h).children("Muted item, small")),
		),
	),
	h.div
		.class("max-w-xl rounded-md border")
		.children(
			ListRow(h, {
				divided: true,
				selected: true,
				title: "payment-svc",
				meta: "selected",
				trailing: "612 ms",
			}),
			ListRow(h, {
				divided: true,
				density: "compact",
				title: "inventory-svc",
				meta: "compact",
				trailing: "41 ms",
			}),
		),
]

const KeyValues = (h: H) =>
	KeyValueList(h, { divided: true, className: "max-w-md" }).children(
		KeyValue(h, { label: "Service" }, ["checkout-svc"]),
		KeyValue(h, { label: "Trace id", mono: true, copy: { status: "idle", onCopy: NOOP } }, [TRACE_ID]),
		KeyValue(h, { label: "Status" }, ["Error"]),
	)

const Meters = (h: H) =>
	h.div.class("flex max-w-md flex-col gap-3").children(
		Meter(h, { value: 0.62, label: "Quota used" }),
		Meter(h, { value: 0.91, tone: "crit", label: "Error budget" }),
		SegmentedBar(h, {
			label: "Status mix",
			segments: [
				{ key: "ok", value: 82, className: "bg-severity-info" },
				{ key: "warn", value: 12, className: "bg-severity-warn" },
				{ key: "crit", value: 6, className: "bg-severity-error" },
			],
		}),
		MiniBars(h, { values: BARS, label: "Requests per minute", className: "h-8 w-48 text-primary" }),
	)

const Stats = (h: H) =>
	KitRow(h, undefined, [
		StatFigure(h, { value: "412", unit: "req/s", size: "sm" }),
		StatFigure(h, { value: "238", unit: "ms", size: "md", mono: true }),
		StatFigure(h, { value: "99.82", unit: "%", size: "lg" }),
		Delta(h, { ratio: 0.12 }),
		Delta(h, { ratio: -0.08 }),
		Delta(h, { ratio: 0.24, invert: true }),
		Delta(h, { ratio: 0 }),
	])

const Skeletons = (h: H) =>
	h.div
		.class("grid grid-cols-2 gap-6")
		.children(
			h.div
				.class("flex flex-col gap-2")
				.children(
					Skeleton(h, { className: "h-4 w-48" }),
					Skeleton(h, { className: "h-4 w-32" }),
					SkeletonList(h, { rows: 3, label: "Loading services" }),
				),
			TableSkeleton(h, { columns: 3, rows: 3 }),
		)

const Tables = (h: H) =>
	Table(h).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Service"]),
				TableHead(h, ["Req/s"], "text-right"),
				TableHead(h, ["Errors"], "text-right"),
				TableHead(h, ["p95"], "text-right"),
			),
		),
		TableBody(h).children(
			...Arr.map(ROWS, (row) =>
				TableRow(h)
					.key(row.service)
					.children(
						TableCell(h).children(row.service),
						TableCell(h, "text-right").children(row.rps),
						TableCell(h, "text-right").children(row.errors),
						TableCell(h, "text-right").children(row.p95),
					),
			),
		),
	)

const TypeAndStacks = (h: H) => [
	VStack(h, { gap: "2", className: "max-w-md" }).children(
		Typography(h, { size: "sm", weight: "medium", tone: "foreground" }).children("checkout-api"),
		Typography(h, { size: "xs", tone: "muted" }).children("Meta: 1.2k requests in this window"),
		Typography(h, { size: "2xs", tone: "subtle", mono: true }).children("4bf92f35 · 12.4ms"),
		Typography(h, { size: "xs", tone: "error" }).children("Couldn't load the service map"),
	),
	HStack(h, { gap: "2", wrap: true }).children(
		Typography(h, { size: "xs", tone: "muted" }).children("Row"),
		Typography(h, { size: "xs", tone: "soft" }).children("gap 2"),
		Typography(h, { size: "xs", tone: "faint" }).children("wraps"),
	),
	HStack(h, { gap: "3", justify: "between", className: "max-w-md" }).children(
		Typography(h, { size: "sm", truncate: true }).children(
			"A long label that truncates before the value",
		),
		Typography(h, { size: "sm", numeric: true }).children("98.2%"),
	),
]

const ErrorStates = (h: H) => [
	h.div
		.class("grid grid-cols-2 gap-6")
		.children(
			h.div
				.class("rounded-md border")
				.children(
					ErrorState(h, { failure: LAB_FAILURE, title: "Couldn't load traces", onRetry: NOOP }),
				),
			h.div
				.class("rounded-md border")
				.children(
					ErrorState(h, {
						failure: LONG_TOKEN_FAILURE,
						title: "Couldn't load traces",
						onRetry: NOOP,
					}),
				),
		),
	ErrorState(h, { failure: LAB_FAILURE, title: "Couldn't load services", variant: "row", onRetry: NOOP }),
	ErrorState(h, { failure: LAB_FAILURE, title: "Couldn't load logs", variant: "inline", onRetry: NOOP }),
]

const Separators = (h: H) => [
	Separator(h, "horizontal"),
	h.div.class("flex h-6 items-center gap-3 text-sm").children("Left ", Separator(h, "vertical"), " Right"),
]

export const KitDisplay = Html.component({
	name: "KitDisplayLab",
	model: Schema.Struct({}),
	message: Message,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		KitPage(
			h,
			{
				title: "Kit: display",
				description: "Surfaces, data display and loading states from the Effect UI kit.",
			},
			[
				KitSection(h, "Card and panel", [CardAndPanel(h)]),
				KitSection(h, "Alert", [Alerts(h)]),
				KitSection(h, "Empty", [Empties(h)]),
				KitSection(h, "Item and list row", Items(h)),
				KitSection(h, "Key value", [KeyValues(h)]),
				KitSection(h, "Meter, segmented bar, mini bars", [Meters(h)]),
				KitSection(h, "Stat figure and delta", [Stats(h)]),
				KitSection(h, "Skeleton and table skeleton", [Skeletons(h)]),
				KitSection(h, "Table", [Tables(h)]),
				KitSection(h, "Typography and stacks", TypeAndStacks(h)),
				KitSection(h, "Error state", ErrorStates(h)),
				KitSection(h, "Separator", Separators(h)),
			],
		),
})
