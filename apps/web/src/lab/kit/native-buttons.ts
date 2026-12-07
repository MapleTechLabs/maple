// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/lab/kit/buttons`: the Effect UI kit's buttons, toggles, chips and small marks, in every variant. */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Alert, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Badge, Kbd, KbdGroup } from "@maple/views/kit/Display"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Toggle } from "@maple/views/kit/Toggle"
import { ToggleGroup, toggledValues } from "@maple/views/kit/ToggleGroup"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { SaveBar } from "../../native/kit/SaveBar"
import { KitPage, KitRow, KitSection } from "./native-layout"

const VARIANTS = [
	"default",
	"secondary",
	"outline",
	"ghost",
	"destructive",
	"destructive-outline",
	"destructive-ghost",
	"link",
	"dashed",
] as const
const TEXT_SIZES = ["xs", "sm", "default", "lg", "xl"] as const
const ICON_SIZES = ["icon-2xs", "icon-xs", "icon-sm", "icon", "icon-lg", "icon-xl"] as const
const BADGE_VARIANTS = [
	"default",
	"secondary",
	"outline",
	"muted",
	"meta",
	"destructive",
	"crit",
	"warn",
	"ok",
	"info",
	"done",
	"tag",
] as const
const BADGE_SIZES = ["xs", "sm", "default", "lg"] as const
const TONES = ["crit", "warn", "ok", "info", "done", "neutral", "live"] as const

const GROUPS = {
	window: { isMultiple: false, initial: ["1h"] },
	layout: { isMultiple: false, initial: ["list"] },
	signals: { isMultiple: true, initial: ["logs", "traces"] },
} as const
type GroupId = keyof typeof GROUPS
const GroupId = Schema.Literals(["window", "layout", "signals"])

const Model = Schema.Struct({
	toggles: Schema.Record(Schema.String, Schema.Boolean),
	groups: Schema.Record(Schema.String, Schema.Array(Schema.String)),
	highlighted: Schema.Record(Schema.String, Schema.Number),
	chips: Schema.Record(Schema.String, Schema.Boolean),
})

const Message = UiSchema.TaggedEnum({
	ClickedToggle: { id: Schema.String },
	ClickedGroupItem: { id: GroupId, value: Schema.String, index: Schema.Number },
	ArrowedGroup: { id: GroupId, index: Schema.Number },
	ClickedChip: { key: Schema.String },
	Noop: {},
})
type Message = typeof Message.Type
type H = Html.H<Message>

const NOOP = Message.Noop()

const items = (...labels: ReadonlyArray<readonly [string, string]>) =>
	Arr.map(labels, ([value, label]) => ({ value, label }))

const ButtonRows = (h: H) =>
	Arr.map(VARIANTS, (variant) =>
		KitRow(h, variant, [
			...Arr.map(TEXT_SIZES, (size) => Button(h, { variant, size }, [size])),
			...Arr.map(ICON_SIZES, (size) =>
				Button(h, { variant, size }, [Icon(h, "PlusIcon")]).attr("aria-label", `${variant} ${size}`),
			),
		]),
	)

const ButtonStates = (h: H) =>
	KitRow(h, undefined, [
		Button(h, {}, ["Save changes"]),
		Button(h, { variant: "outline" }, ["Cancel edit"]),
		Button(h, { isDisabled: true }, ["Disabled"]),
		Button(h, { variant: "outline", isDisabled: true }, ["Disabled outline"]),
		Button(h, { isLoading: true }, ["Save changes"]),
		Button(h, { variant: "outline", isLoading: true }, ["Save changes"]),
		Button(h, { variant: "outline" }, [Icon(h, "PlusIcon"), " With icon"]),
	])

const IconButtons = (h: H) =>
	KitRow(h, undefined, [
		IconButton(h, { label: "Add widget" }, [Icon(h, "PlusIcon")]),
		IconButton(h, { label: "Delete row", variant: "outline" }, [Icon(h, "TrashIcon")]),
		IconButton(h, { label: "Notifications", size: "icon" }, [Icon(h, "BellIcon")]),
		IconButton(h, { label: "Filters disabled", isDisabled: true }, [Icon(h, "FilterIcon")]),
	])

const TOGGLES = [
	["wrap", {}, "Wrap"],
	["wrap-pressed", {}, "Wrap"],
	["follow", { variant: "outline" }, "Follow"],
	["follow-pressed", { variant: "outline" }, "Follow"],
	["xs", { size: "xs" }, "xs"],
	["sm", { size: "sm" }, "sm"],
	["lg", { size: "lg" }, "lg"],
	["disabled", { isDisabled: true }, "Disabled"],
] as const

const Toggles = (h: H, model: typeof Model.Type) =>
	KitRow(
		h,
		undefined,
		Arr.map(TOGGLES, ([id, options, label]) =>
			Toggle(
				h,
				{ ...options, isPressed: model.toggles[id] ?? false, onClick: Message.ClickedToggle({ id }) },
				[label],
			),
		),
	)

const groupOf = (
	h: H,
	model: typeof Model.Type,
	id: GroupId,
	config: Readonly<{
		label: string
		items: ReadonlyArray<{ value: string; label: string }>
		variant?: "default" | "outline"
		size?: "sm"
		isConnected?: boolean
	}>,
) =>
	ToggleGroup(h, {
		...config,
		isMultiple: GROUPS[id].isMultiple,
		values: model.groups[id] ?? GROUPS[id].initial,
		highlightedIndex: model.highlighted[id] ?? 0,
		onClick: (value, index) => Message.ClickedGroupItem({ id, value, index }),
		onArrow: (index) => Message.ArrowedGroup({ id, index }),
	})

const ToggleGroups = (h: H, model: typeof Model.Type) => [
	KitRow(h, "outline (track)", [
		groupOf(h, model, "window", {
			label: "Window",
			variant: "outline",
			items: items(["15m", "15m"], ["1h", "1h"], ["24h", "24h"], ["7d", "7d"]),
		}),
	]),
	KitRow(h, "default", [
		groupOf(h, model, "layout", { label: "Layout", items: items(["list", "List"], ["grid", "Grid"]) }),
	]),
	KitRow(h, "standalone, sm", [
		groupOf(h, model, "signals", {
			label: "Signals",
			variant: "outline",
			isConnected: false,
			size: "sm",
			items: items(["logs", "Logs"], ["traces", "Traces"], ["metrics", "Metrics"]),
		}),
	]),
]

const CopyAndRefresh = (h: H) =>
	KitRow(h, undefined, [
		CopyButton(h, {
			key: "trace-id",
			props: { value: "4bf92f3577b34da6a3ce929d0e0e4736", label: "trace id" },
		}),
		CopyButton(h, {
			key: "ingest-key",
			props: { value: "maple_ingest_key", label: "ingest key", idleLabel: "Copy", variant: "outline" },
		}),
		RefreshButton(h, { onRefresh: NOOP }),
		RefreshButton(h, { onRefresh: NOOP, isPending: true, label: "Refreshing" }),
		RefreshButton(h, { onRefresh: NOOP, isIconOnly: true, label: "Reload data" }),
	])

const FilterChips = (h: H, model: typeof Model.Type) => {
	const isPressed = (key: string) => model.chips[key] ?? false
	return KitRow(h, undefined, [
		FilterChip(
			h,
			{
				isPressed: isPressed("errors"),
				onClick: Message.ClickedChip({ key: "errors" }),
				tone: "crit",
				hasDot: true,
				count: "12",
			},
			["Errors"],
		),
		FilterChip(
			h,
			{
				isPressed: isPressed("warnings"),
				onClick: Message.ClickedChip({ key: "warnings" }),
				tone: "warn",
				hasDot: true,
				count: "4",
			},
			["Warnings"],
		),
		FilterChip(
			h,
			{
				isPressed: isPressed("ok"),
				onClick: Message.ClickedChip({ key: "ok" }),
				tone: "ok",
				size: "xs",
			},
			["Healthy"],
		),
	])
}

const Badges = (h: H) => [
	KitRow(
		h,
		"variants",
		Arr.map(BADGE_VARIANTS, (variant) => Badge(h, { variant }).children(variant)),
	),
	KitRow(h, "sizes, pill, mono", [
		...Arr.map(BADGE_SIZES, (size) => Badge(h, { size, variant: "secondary" }).children(size)),
		Badge(h, { pill: true, variant: "muted" }).children("pill"),
		Badge(h, { mono: true, variant: "outline" }).children("12,480"),
	]),
]

const StatusDots = (h: H) =>
	KitRow(h, undefined, [
		...Arr.map(TONES, (tone) =>
			h.span.class("flex items-center gap-1.5 text-xs").children(StatusDot(h, { tone }), ` ${tone}`),
		),
		StatusDot(h, { tone: "crit", size: "sm" }),
		StatusDot(h, { tone: "crit", size: "lg" }),
	])

const KbdAndInlineCode = (h: H) =>
	KitRow(h, undefined, [
		Kbd(h).children("K"),
		KbdGroup(h).children(Kbd(h).children("Cmd"), Kbd(h).children("Shift"), Kbd(h).children("P")),
		h.span
			.class("text-sm")
			.children(
				"Set ",
				InlineCode(h).children("service.name"),
				" or run ",
				InlineCode(h, { variant: "plain" }).children("maple login"),
				".",
			),
	])

const TextLinks = (h: H) =>
	KitRow(h, undefined, [
		TextLinkButton(h).on("click", NOOP).children("View all →"),
		TextLink(h, { href: "#text-link" }).children("Open settings"),
		TextLinkButton(h, { tone: "muted" }).on("click", NOOP).children("Clear filters"),
		TextLinkButton(h, { tone: "muted", isMono: true, className: "text-3xs" })
			.on("click", NOOP)
			.children("+4 more"),
		TextLinkButton(h, { isDisabled: true }).on("click", NOOP).children("Disabled"),
	])

const CardButtons = (h: H) =>
	KitRow(
		h,
		undefined,
		Arr.map(
			[
				["Resting", false, false],
				["Selected", true, false],
				["Disabled", false, true],
			] as const,
			([title, isSelected, isDisabled]) =>
				CardButton(h, { isSelected, isDisabled, className: "flex w-56 flex-col gap-1 p-3" })
					.on("click", NOOP)
					.children(
						h.span.class("text-sm font-medium").children(title),
						h.span
							.class("text-xs text-muted-foreground")
							.children("A whole card as one click target."),
					),
		),
	)

/** The kit action bar in its uses; `isSticky: false` so the lab shows them in place, not stuck. */
const ActionBars = (h: H) => [
	KitRow(h, "Unsaved changes (settings save bar)", [
		...SaveBar(h, { isDirty: true, isSticky: false, onDiscard: NOOP, onSave: NOOP }),
	]),
	KitRow(h, "Save bar, with context", [
		...SaveBar(h, {
			isDirty: true,
			isSticky: false,
			changeCount: 2,
			context: "Applies to 3 members on their next request.",
			saveLabel: "Save role",
			onDiscard: NOOP,
			onSave: NOOP,
		}),
	]),
	KitRow(h, "Save bar, saving", [
		...SaveBar(h, { isDirty: true, isPending: true, isSticky: false, onDiscard: NOOP, onSave: NOOP }),
	]),
	KitRow(h, "Editor, with a notice", [
		ActionBar(h, {
			label: "Rule actions",
			isSticky: false,
			className: "w-full",
			notice: [
				Alert(h, { variant: "crit", size: "sm" }).children(
					Icon(h, "CircleXmarkIcon"),
					AlertTitle(h).children("Couldn't save the rule"),
				),
			],
			leading: [
				Typography(h, { size: "sm", tone: "muted" }).children("Drop health checks from api-gateway"),
			],
			actions: [
				Button(h, { variant: "outline", size: "sm" }, ["Cancel"]),
				Button(h, { size: "sm" }, ["Save changes"]),
			],
		}),
	]),
	KitRow(h, "Step flow", [
		ActionBar(h, {
			label: "Step actions",
			as: "footer",
			isSticky: false,
			className: "w-full",
			leading: [Button(h, { variant: "ghost", size: "sm" }, [Icon(h, "ArrowLeftIcon"), "Back"])],
			actions: [
				Typography(h, { size: "xs", tone: "muted" }).children("We keep listening while you move on."),
				Button(h, { size: "sm" }, ["Continue", Icon(h, "ArrowRightIcon")]),
			],
		}),
	]),
]

export const KitButtons = Html.component({ name: "KitButtonsLab", model: Model, message: Message }).make({
	init: () => ({
		toggles: { "wrap-pressed": true, "follow-pressed": true },
		groups: {},
		highlighted: {},
		chips: { errors: true },
	}),
	update: {
		ClickedToggle: ($, { id }) => ({
			...$.model,
			toggles: { ...$.model.toggles, [id]: !($.model.toggles[id] ?? false) },
		}),
		ClickedGroupItem: ($, { id, value, index }) => ({
			...$.model,
			groups: {
				...$.model.groups,
				[id]: toggledValues($.model.groups[id] ?? GROUPS[id].initial, value, GROUPS[id].isMultiple),
			},
			highlighted: { ...$.model.highlighted, [id]: index },
		}),
		ArrowedGroup: ($, { id, index }) => ({
			...$.model,
			highlighted: { ...$.model.highlighted, [id]: index },
		}),
		ClickedChip: ($, { key }) => ({
			...$.model,
			chips: { ...$.model.chips, [key]: !($.model.chips[key] ?? false) },
		}),
		Noop: ($) => $.model,
	},
	view: (h, model) =>
		KitPage(
			h,
			{
				title: "Kit: buttons",
				description: "Buttons, toggles, chips, badges and inline marks from the Effect UI kit.",
			},
			[
				KitSection(h, "Button variants x sizes", ButtonRows(h)),
				KitSection(h, "Button states", [ButtonStates(h)]),
				KitSection(h, "Icon button", [IconButtons(h)]),
				KitSection(h, "Text link", [TextLinks(h)]),
				KitSection(h, "Card button", [CardButtons(h)]),
				KitSection(h, "Toggle", [Toggles(h, model)]),
				KitSection(h, "Toggle group", ToggleGroups(h, model)),
				KitSection(h, "Copy and refresh buttons", [CopyAndRefresh(h)]),
				KitSection(h, "Filter chip", [FilterChips(h, model)]),
				KitSection(h, "Badge", Badges(h)),
				KitSection(h, "Status dot", [StatusDots(h)]),
				KitSection(h, "Kbd and inline code", [KbdAndInlineCode(h)]),
				KitSection(h, "Action bar", ActionBars(h)),
			],
		),
})
