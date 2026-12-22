import { Mount, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { formatNumber } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, Option, Schema, Stream } from "effect"
import {
	FLAME_REVISION_ATTRIBUTE,
	flameChartStream,
	publishFlameProps,
} from "../../profiles/flame-chart-binding"
import { type FlameNode, layoutFlame } from "../../profiles/flame-geometry"
import { FrameScope } from "../../profiles/profile-tree"
import {
	formatProfileValue,
	share,
	shortSource,
	sourceOf,
} from "../../profiles/profile-flamegraph-view.helpers"
import {
	type FunctionTotal,
	matchedValue,
	type ProfileInput,
	type ProfileNode,
	profileTree,
	scopedStacks,
	topFunctions,
} from "../../profiles/profile-tree"
import { XmarkIcon } from "../control-icons"
import { stripClass } from "../rule.helpers"
import { Button } from "../Button"
import { CompactSearchInput } from "../CompactSearchInput"
import { Kbd } from "../Display"
import { EmptyMessage } from "../Empty"
import { popupSurfaceStyles } from "../popup-surface.styles"
import { IconTree } from "../IconTree"
import { SegmentedSelect } from "../SegmentedSelect"
import { HStack, VStack } from "../Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "../Table"
import { tooltipTrigger } from "../TooltipTrigger"
import { Typography } from "../Typography"

// The profile flame chart (Effect UI), as `../../profiles/profile-flamegraph` and its view: a
// zoomable icicle of a window's call stacks drawn on a canvas by a Mount, with its header, the
// selected frame and the key hints. The caller owns the frame scope (the top functions table it
// draws beside the chart ranks the same frames); a new `profileKey` drops the zoom, selection and
// search, as Foldkit's `reset`.

export { FrameScope } from "../../profiles/profile-tree"
export {
	formatProfileValue,
	profileSummary,
	shortSource,
} from "../../profiles/profile-flamegraph-view.helpers"

const ProfileStack = Schema.Struct({
	frames: Schema.Array(Schema.String),
	files: Schema.Array(Schema.String),
	lines: Schema.Array(Schema.Number),
	value: Schema.Number,
})

/** `ProfileInput` (`@maple/domain/profiles`): the stacks and the window's total. */
export const ProfileInputSchema = Schema.Struct({
	stacks: Schema.Array(ProfileStack),
	totalValue: Schema.Number,
})

export const ProfileFlamegraphProps = Schema.Struct({
	/** The chart's id: its element's `data-profile-flamegraph` and its published props. */
	id: Schema.String,
	input: ProfileInputSchema,
	/** The sample type's unit: `nanoseconds`, `bytes` or `count`. */
	unit: Schema.String,
	scope: FrameScope,
	/** Rows of stack shown before the chart scrolls; a narrow panel passes fewer. */
	maxRows: Schema.optional(Schema.Number),
	/** A narrow panel: fewer key hints. */
	isCompact: Schema.optional(Schema.Boolean),
	/** Names the profile: a new one (another range or service) goes back to the whole profile. */
	profileKey: Schema.optional(Schema.String),
})
export type ProfileFlamegraphProps = typeof ProfileFlamegraphProps.Type

export const ProfileFlamegraphModel = Schema.Struct({
	selectedNodeId: Schema.Option(Schema.String),
	search: Schema.String,
	isZoomed: Schema.Boolean,
	/** Bumped by Reset: the canvas returns to the whole profile when it changes. */
	resetToken: Schema.Number,
	/** The `profileKey` the Model has caught up with. */
	profileKey: Schema.String,
	/** The scope the selection was made in: a selection in one scope names nothing in the other. */
	selectedIn: FrameScope,
})
export type ProfileFlamegraphModel = typeof ProfileFlamegraphModel.Type

export const ProfileFlamegraphMessage = UiSchema.TaggedEnum({
	SelectedFrame: { nodeId: Schema.NullOr(Schema.String) },
	ChangedZoom: { isZoomed: Schema.Boolean },
	ClickedReset: {},
	ChangedSearch: { value: Schema.String },
	PickedScope: { scope: FrameScope },
	ClearedSearch: {},
	ChangedProfile: { profileKey: Schema.String },
})
export type ProfileFlamegraphMessage = typeof ProfileFlamegraphMessage.Type

export const ProfileFlamegraphEvents = UiSchema.TaggedEnum({
	/** All frames or own code: the caller sets `scope`. */
	RequestedScope: { scope: FrameScope },
})
export type ProfileFlamegraphEvents = typeof ProfileFlamegraphEvents.Type

const ProfileFlamegraphDef = Html.component({
	name: "ProfileFlamegraph",
	props: ProfileFlamegraphProps,
	model: ProfileFlamegraphModel,
	message: ProfileFlamegraphMessage,
	events: ProfileFlamegraphEvents,
})

/** The hover box the chart moves itself: hidden until a frame is under the pointer. */
const FLAME_TOOLTIP_CLASS = cn(
	popupSurfaceStyles,
	"pointer-events-none absolute z-20 hidden max-w-md rounded-md px-2 py-1.5 font-sans text-xs before:rounded-md-inset",
)

/** Builds the canvas chart inside its element and keeps it on the props published for `chartId`. */
export const MountFlameChart = Mount.makeStream(
	"MountProfileFlameChart",
	{ args: { chartId: Schema.String, maxRows: Schema.Number } },
	(element: HTMLElement, { chartId, maxRows }) =>
		flameChartStream(element, chartId, { maxRows, tooltipClass: FLAME_TOOLTIP_CLASS }, (report) =>
			report._tag === "SelectedFrame"
				? ProfileFlamegraphMessage.SelectedFrame({ nodeId: report.nodeId })
				: ProfileFlamegraphMessage.ChangedZoom({ isZoomed: report.isZoomed }),
		),
)

const SCOPE_OPTIONS: ReadonlyArray<{ value: FrameScope; label: string }> = [
	{ value: "all", label: "All frames" },
	{ value: "app", label: "Own code" },
]

/** Rows of stack the chart shows before it scrolls. */
const DEFAULT_MAX_ROWS = 22

const HINT_KBD = "h-4 font-mono text-4xs"

type H = Html.H<ProfileFlamegraphMessage>

const Header = (h: H, model: ProfileFlamegraphModel, scope: FrameScope, root: ProfileNode, unit: string) =>
	// In a narrow panel the controls drop under the title instead of running into it.
	HStack(h, {
		align: "center",
		justify: "between",
		gap: "3",
		wrap: true,
		className: stripClass("bar"),
	}).children(
		HStack(h, {
			gap: "2",
			align: "center",
			className: "min-w-0 text-xs font-medium text-muted-foreground",
		}).children(
			Typography(h, { tone: "foreground", className: "whitespace-nowrap" }).children("Flame graph"),
			Typography(h, { tone: "subtle", numeric: true }).children(formatProfileValue(root.total, unit)),
			model.search !== "" &&
				Typography(h, { tone: "subtle", numeric: true }).children(
					`${share(matchedValue(root, model.search), root.total)} matches`,
				),
		),
		HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
			model.isZoomed &&
				Button(h, { variant: "ghost", size: "sm", className: "h-6 gap-1 text-xs" }, [
					IconTree(h, XmarkIcon, "XmarkIcon"),
					"Reset zoom",
				]).on("click", ProfileFlamegraphMessage.ClickedReset()),
			SegmentedSelect(h, {
				options: SCOPE_OPTIONS,
				value: scope,
				onChange: (picked) => ProfileFlamegraphMessage.PickedScope({ scope: picked }),
				size: "xs",
				ariaLabel: "Frames shown",
			}),
			CompactSearchInput(h, {
				value: model.search,
				placeholder: "Search functions…",
				ariaLabel: "Search functions in the flame graph",
				onInput: (value) => ProfileFlamegraphMessage.ChangedSearch({ value }),
				onClear: ProfileFlamegraphMessage.ClearedSearch(),
				className: "w-44 min-w-0 shrink",
			}),
		),
	)

const Stat = (h: H, label: string, value: string) =>
	VStack(h, { gap: "0.5", className: "shrink-0" }).children(
		Typography(h, { size: "2xs", tone: "muted" }).children(label),
		Typography(h, { size: "xs", numeric: true, weight: "medium" }).children(value),
	)

/** The selected frame: what it is, where it lives, and how much of its caller and the profile it is. */
const Selection = (h: H, frame: FlameNode, root: ProfileNode, unit: string) => {
	const { node, parent } = frame
	return HStack(h, { gap: "5", align: "center", wrap: true, className: "border-t px-3 py-2" }).children(
		VStack(h, { gap: "0.5", className: "min-w-0 flex-1 basis-48" }).children(
			Typography(h, { size: "xs", mono: true, weight: "medium", truncate: true }).children(node.name),
			Typography(h, { size: "2xs", mono: true, tone: "muted", truncate: true }).children(
				sourceOf(node) === "" ? "No source location" : sourceOf(node),
			),
		),
		Stat(h, "Self", formatProfileValue(node.self, unit)),
		Stat(h, "Total", formatProfileValue(node.total, unit)),
		Stat(h, "Of profile", share(node.total, root.total)),
		parent !== null &&
			parent.node.id !== root.id &&
			Stat(h, "Of its caller", share(node.total, parent.node.total)),
	)
}

const Hint = (h: H, keys: string, label: string) =>
	h.span.class("whitespace-nowrap").children(Kbd(h, HINT_KBD).children(keys), ` ${label}`)

const Footer = (h: H, stacks: number, isCompact: boolean) =>
	HStack(h, {
		align: "center",
		justify: "between",
		gap: "3",
		wrap: true,
		className: "border-t bg-surface-sunken px-3 py-1.5 text-3xs text-muted-foreground",
	}).children(
		HStack(h, { gap: "3", align: "center", wrap: true }).children(
			Hint(h, "Ctrl + scroll", "zoom"),
			Hint(h, "Drag", "pan"),
			// A narrow panel keeps the two gestures nobody would guess.
			...(isCompact
				? []
				: [
						Hint(h, "W A S D", "navigate"),
						Hint(h, "Double-click", "zoom to frame"),
						Hint(h, "Esc", "zoom out, then deselect"),
					]),
		),
		Typography(h, { numeric: true }).children(`${formatNumber(stacks)} stacks`),
	)

/** The profile flame chart: `ProfileFlamegraph(h, { key, props, onEmit: { RequestedScope } })`. */
export const ProfileFlamegraph = ProfileFlamegraphDef.make({
	init: ({ props }) => ({
		selectedNodeId: Option.none(),
		search: "",
		isZoomed: false,
		resetToken: 0,
		profileKey: props.profileKey ?? "",
		selectedIn: props.scope,
	}),
	update: {
		SelectedFrame: ($, { nodeId }) =>
			$.evolve({ selectedNodeId: Option.fromNullOr(nodeId), selectedIn: $.props.scope }),
		// Every new chart reports its zoom once, usually what the Model already holds.
		ChangedZoom: ($, { isZoomed }) => (isZoomed === $.model.isZoomed ? $.model : $.evolve({ isZoomed })),
		ClickedReset: ($) => $.evolve({ resetToken: (token) => Num.increment(token) }),
		ChangedSearch: ($, { value }) => $.evolve({ search: value }),
		PickedScope: ($, { scope }) =>
			scope === $.props.scope
				? $.model
				: $.evolve({ selectedNodeId: Option.none() }).emit(
						ProfileFlamegraphEvents.RequestedScope({ scope }),
					),
		ClearedSearch: ($) => $.evolve({ search: "" }),
		// The view for a new profile in the same place: back to the whole profile, nothing selected.
		ChangedProfile: ($, { profileKey }) =>
			profileKey === $.model.profileKey
				? $.model
				: $.evolve({
						profileKey,
						selectedNodeId: Option.none(),
						search: "",
						resetToken: (token) => Num.increment(token),
					}),
	},
	subscriptions: ($) => [
		Subscription.make("ProfileFlamegraphProfile", $.props.profileKey ?? "", (profileKey) =>
			Stream.make(ProfileFlamegraphMessage.ChangedProfile({ profileKey })),
		),
	],
	view: (h, model) => {
		const { id, input, unit, scope } = h.props
		if (input.stacks.length === 0)
			return EmptyMessage(h, { dashed: true }).children("No profile samples in this window")
		const root = profileTree(scopedStacks(input, scope))
		// The two scopes are different trees: a selection in one names nothing in the other.
		const selected = Option.flatMap(
			Option.filter(model.selectedNodeId, () => model.selectedIn === scope),
			(nodeId) => Option.fromUndefinedOr(layoutFlame(root).byId.get(nodeId)),
		)
		const revision = publishFlameProps(id, {
			root,
			// A refetch rebuilds the tree: the chart keeps its zoom while this stays the same.
			viewKey: `${id}:${scope}`,
			search: model.search,
			selectedId: Option.getOrNull(Option.map(selected, (frame) => frame.node.id)),
			resetToken: model.resetToken,
			formatValue: (value) => formatProfileValue(value, unit),
		})
		return h.div.attrs({ class: "border", "data-profile-flamegraph": id }).children(
			Header(h, model, scope, root, unit),
			// The canvas chart builds itself inside this element and follows the revision attribute.
			h.div
				.key(id)
				.attrs({
					class: "relative font-mono outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
					[FLAME_REVISION_ATTRIBUTE]: revision,
					// It takes focus and its own keys, which is what an application is; the picture
					// inside is the canvas, named by the chart.
					role: "application",
					"aria-label":
						"Flame chart navigation. Arrow keys move between frames, Enter zooms to the selected frame, W and S zoom, A and D pan, Escape resets the zoom and then clears the selection.",
				})
				.onMount(MountFlameChart({ chartId: id, maxRows: h.props.maxRows ?? DEFAULT_MAX_ROWS })),
			Option.match(selected, {
				onNone: () => null,
				onSome: (frame) => Selection(h, frame, root, unit),
			}),
			Footer(h, input.stacks.length, h.props.isCompact ?? false),
		)
	},
})

export type TopFunctionsOptions = Readonly<{
	unit: string
	limit: number
	/** The flame graph's scope, so the table ranks the same frames it draws. */
	scope?: FrameScope | undefined
	/** A narrow panel: the source moves under the name and the share column goes. */
	compact?: boolean | undefined
}>

// Below 560px of table (a phone) the source moves under the function name and the self share drops,
// as in the compact table, instead of five columns overlapping.
const WIDE_CELL = "hidden @min-[560px]/functions:table-cell"
const NARROW_ONLY = "@min-[560px]/functions:hidden"

const FunctionRow = <M>(h: Html.H<M>, row: FunctionTotal, total: number, options: TopFunctionsOptions) => {
	const source = Typography(h, { mono: true, size: "xs", tone: "muted", truncate: true }).children(
		shortSource(row),
	)
	const name = Typography(h, { mono: true, size: "xs", truncate: true }).children(row.name)
	const titled = tooltipTrigger(sourceOf(row) === "" ? row.name : `${row.name}\n${sourceOf(row)}`)
	const isCompact = options.compact === true
	return TableRow(h).children(
		isCompact
			? TruncatedTableCell(h, "max-w-0 w-full")
					.attrs(titled)
					.children(VStack(h, { gap: "0.5", className: "min-w-0" }).children(name, source))
			: TruncatedTableCell(h, "max-w-0 w-full @min-[560px]/functions:w-2/5")
					.attrs(titled)
					.children(
						VStack(h, { gap: "0.5", className: "min-w-0" }).children(
							name,
							Typography(h, {
								mono: true,
								size: "xs",
								tone: "muted",
								truncate: true,
								className: NARROW_ONLY,
							}).children(shortSource(row)),
						),
					),
		!isCompact && TruncatedTableCell(h, cn("max-w-0 w-2/5", WIDE_CELL)).children(source),
		NumericTableCell(h, "whitespace-nowrap").children(formatProfileValue(row.self, options.unit)),
		!isCompact &&
			NumericTableCell(h, cn("whitespace-nowrap", WIDE_CELL)).children(share(row.self, total)),
		NumericTableCell(h, "whitespace-nowrap").children(formatProfileValue(row.total, options.unit)),
	)
}

/** The functions that used the most themselves, with what they and their callees used in all. */
export const TopFunctionsTable = <M>(h: Html.H<M>, input: ProfileInput, options: TopFunctionsOptions) => {
	const isCompact = options.compact === true
	return h.div
		.class("@container/functions")
		.children(
			Table(h, { variant: "card", size: "sm", ariaLabel: "Top functions" }).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Function"]),
						!isCompact && TableHead(h, ["Source"], WIDE_CELL),
						TableHead(h, ["Self"], "text-right"),
						!isCompact &&
							TableHead(h, ["Self share"], cn("text-right whitespace-nowrap", WIDE_CELL)),
						TableHead(h, ["Total"], "text-right"),
					),
				),
				TableBody(h).children(
					Arr.map(topFunctions(scopedStacks(input, options.scope ?? "all"), options.limit), (row) =>
						FunctionRow(h, row, input.totalValue, options),
					),
				),
			),
		)
}
