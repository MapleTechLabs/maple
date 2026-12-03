// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session's sticky bar: the view tabs, and for every view but the Overview the filter and Display. */
import { Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { Popover, PopoverEvents, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Stream } from "effect"
import { SessionMessage as Msg, type SessionModel, type SessionView, type ViewOption } from "./messages"

type H = Html.H<Msg>

type OptionRow = Readonly<{ id: string; option: ViewOption; label: string; hint: string }>

const AGENT_SPANS_ONLY: OptionRow = {
	id: "agent-spans-only",
	option: "agentSpansOnly",
	label: "Agent spans only",
	hint: "Hides the app's own HTTP and DB spans.",
}

/** The Display popover's switches for a view; the Overview has none. */
const optionsOf = (view: SessionView): ReadonlyArray<OptionRow> => {
	if (view === "trace")
		return [
			AGENT_SPANS_ONLY,
			{
				id: "collapse-idle",
				option: "collapseIdle",
				label: "Collapse idle",
				hint: "Folds the gaps where nothing ran.",
			},
		]
	if (view === "flow")
		return [
			AGENT_SPANS_ONLY,
			{
				id: "merge-repeats",
				option: "mergeRepeats",
				label: "Merge repeat tools",
				hint: "Draws one node for a tool called back to back.",
			},
		]
	return [
		{
			id: "show-thinking",
			option: "showThinking",
			label: "Show thinking",
			hint: "Keeps the model's reasoning blocks in the transcript.",
		},
		{
			id: "expand-tool-payloads",
			option: "showPayloads",
			label: "Expand tool payloads",
			hint: "Opens every tool call's arguments and result.",
		},
	]
}

const OptionRowView = (h: H, model: SessionModel, row: OptionRow) =>
	HStack(h, { gap: "4", justify: "between" })
		.key(row.id)
		.children(
			h.div.class("space-y-0.5").children(
				Label(h, { className: "cursor-pointer" })
					.attrs({ for: row.id, id: `${row.id}-label` })
					.children(row.label),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(row.hint),
			),
			// The `id` goes to the hidden input the label targets; the switch is labelled by it.
			...SwitchControl(h, {
				id: `${row.id}-switch`,
				inputId: row.id,
				labelledBy: `${row.id}-label`,
				isChecked: model.options[row.option],
				onToggle: Msg.ToggledOption({ option: row.option }),
			}),
		)

const DISPLAY_ID = "agent-session-display"

/** What this view shows, behind one trigger. */
const DisplayOptions = (h: H, model: SessionModel, view: SessionView) => {
	const rows = optionsOf(view)
	const on = Arr.filter(rows, (row) => model.options[row.option]).length
	return Popover(h, {
		key: DISPLAY_ID,
		props: { id: DISPLAY_ID, open: model.isDisplayOpen, align: "end" },
		onEmit: (event) =>
			PopoverEvents.match(event, {
				RequestedOpen: () => Msg.ChangedDisplayOpen({ open: true }),
				RequestedClose: () => Msg.ChangedDisplayOpen({ open: false }),
			}),
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover
						.trigger(
							Button(
								h,
								{
									variant: "outline",
									size: "xs",
									isOpenFilled: true,
									slot: "popover-trigger",
								},
								[
									Icon(h, "SlidersIcon", { size: 14, className: "text-muted-foreground" }),
									"Display",
									Typography(h, { tone: "muted", numeric: true }).children(
										`· ${on} of ${rows.length}`,
									),
								],
							),
						)
						.attr("aria-label", `Display options, ${on} of ${rows.length} shown`),
					PopoverPortal(h, popover, { className: "w-72 space-y-3" }).children(
						...Arr.map(rows, (row) => OptionRowView(h, model, row)),
					),
				),
			),
	})
}

/** Publishes the bar's height on its parent, so the views' sticky rulers stack under a wrapped bar. */
const PublishControlsHeight = Mount.makeStream(
	"PublishAgentSessionControlsHeight",
	{},
	(element: HTMLElement) =>
		Stream.callback<never>(() =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const publish = () =>
						element.parentElement?.style.setProperty(
							"--session-controls-height",
							`${element.offsetHeight}px`,
						)
					publish()
					const observer = new ResizeObserver(publish)
					observer.observe(element)
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.andThen(Effect.never)),
		),
)

/** The sticky bar: the view tabs, and for every view but the Overview the filter and Display. */
export const ControlBar = (h: H, model: SessionModel, view: SessionView, tabList: View.Content<Msg>) =>
	HStack(h, {
		align: "center",
		wrap: true,
		className: "sticky top-0 z-10 gap-x-3 gap-y-2 border-border border-b bg-background pb-2",
	})
		.onMount(PublishControlsHeight())
		.children(
			tabList,
			view !== "overview" &&
				HStack(h, { gap: "2", align: "center", wrap: true, className: "ml-auto" }).children(
					// Not debounced: it filters spans already in hand.
					SearchInput(h, {
						id: "agent-session-filter",
						size: "sm",
						className: "w-56",
						placeholder: view === "transcript" ? "Filter transcript" : "Filter spans",
						value: model.query,
						onInput: (value) => Msg.ChangedQuery({ value }),
						onClear: Msg.ChangedQuery({ value: "" }),
					}),
					DisplayOptions(h, model, view),
				),
		)
