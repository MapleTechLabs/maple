import { ALERT_FLOW_NODE_KINDS } from "@maple/domain/alert-flows"
import { portNodeToneClass } from "@maple/views/service-map/xyflow/port-node"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { iconButton } from "@maple/views/ui/icon-button"
import { inlineRenameInput } from "@maple/views/ui/inline-rename-input"
import { segmentedSelect } from "@maple/views/ui/segmented-select"
import { skeleton } from "@maple/views/ui/skeleton"
import { hstack, vstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import { switchControl } from "@maple/views/ui/switch"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { PageViewInputs } from "../../../contract"
import { dashboardPage } from "../../../kit/dashboard-page"
import { detailTitle } from "../../../kit/detail-header"
import { resourceNotFound } from "../../../kit/resource-not-found"
import { flowsHref } from "../shared/data"
import { KIND_META, portLabel, SHADOW_MODE } from "../shared/kinds"
import { isGraphChanged, lastRunMatchesGraph, problemsOf, type SaveBlock, saveBlock } from "./derive"
import { Message, type Model } from "./model"
import { flowCanvasView } from "./view-canvas"
import { inspector, versionBadge } from "./view-inspector"

type H = HtmlBuilder<Message>

export const NAME_INPUT_ID = "alert-flow-name"

const SAVE_HINT = {
	loading: "Loading the flow…",
	saving: "Saving…",
	unchanged: "No changes to save",
	empty: "Add a step first",
	unnamed: "Name the flow first",
	invalid: "Fix the problems first",
} as const satisfies Record<Exclude<SaveBlock, null>, string>

const titleOf = (h: H, model: Model): Html =>
	model.isRenaming
		? inlineRenameInput(h, {
				isPageTitle: true,
				className: "w-full max-w-md",
				attributes: [
					h.Id(NAME_INPUT_ID),
					h.AriaLabel("Flow name"),
					h.Value(model.name),
					h.Autofocus(true),
					h.OnInput((value) => Message.ChangedName({ value })),
					h.OnBlur(Message.FinishedRename()),
					h.OnKeyDown((key) =>
						key === "Enter" || key === "Escape"
							? Message.FinishedRename()
							: Message.ChangedName({ value: model.name }),
					),
				],
			})
		: detailTitle(h, {
				kind: [model.editingId === null ? "New alert flow" : "Alert flow"],
				title: [model.name],
				adornment: [
					iconButton(
						h,
						{
							label: "Rename",
							size: "icon-xs",
							variant: "ghost-muted",
							attributes: [h.OnClick(Message.ClickedRename())],
						},
						[icon(h, "PencilIcon")],
					),
					...versionBadge(h, model),
				],
			})

const saveLabel = (model: Model): string =>
	model.editingId === null
		? "Create flow"
		: model.saved !== null && isGraphChanged(model)
			? `Save v${model.saved.version + 1}`
			: "Save"

const headerActions = (h: H, model: Model): Html => {
	const block = saveBlock(model)
	return hstack(h, { gap: "3", wrap: true }, [
		segmentedSelect(h, {
			ariaLabel: "Mode",
			size: "sm",
			value: model.mode,
			options: [
				{ value: SHADOW_MODE, label: "Shadow" },
				{ value: "live", label: "Live" },
			],
			onChange: (mode) => Message.ChangedMode({ mode }),
		}),
		hstack(h, { gap: "2" }, [
			...switchControl(h, {
				id: "alert-flow-enabled",
				inputId: "alert-flow-enabled-input",
				isChecked: model.enabled,
				ariaLabel: "Enabled",
				onToggle: Message.ToggledEnabled(),
			}),
			typography(h, { size: "ui", tone: "muted" }, ["Enabled"]),
		]),
		button(
			h,
			{
				size: "sm",
				isDisabled: block !== null && block !== "saving",
				isLoading: model.isSaving,
				attributes: [
					h.OnClick(Message.ClickedSave()),
					...(block === null ? [] : [h.Title(SAVE_HINT[block])]),
				],
			},
			[saveLabel(model)],
		),
	])
}

const palette = (h: H): ReadonlyArray<Html> =>
	Arr.map(ALERT_FLOW_NODE_KINDS, (kind) =>
		button(
			h,
			{
				variant: "outline",
				size: "xs",
				attributes: [
					h.OnClick(Message.ClickedAddNode({ kind })),
					h.AriaLabel(`Add ${KIND_META[kind].palette}`),
				],
			},
			[
				statusDot(h, { tone: "custom", className: portNodeToneClass(KIND_META[kind].tone) }),
				KIND_META[kind].palette,
			],
		),
	)

/** One line for the replay: what the flow would have done against what its rules did alone. */
const backtestLine = (model: Model): string => {
	if (model.backtestState === "loading") return "Replaying the last 7 days of checks…"
	if (model.backtestState === "failed") return "The backtest could not run. Try again in a moment."
	const replay = model.backtest
	if (replay === null) return "Pick every rule first: the backtest replays their checks."
	const notes = Arr.isReadonlyArrayNonEmpty(replay.notes) ? ` ${Arr.join(replay.notes, " ")}` : ""
	return `Last ${replay.days} days: ${replay.runs} ${replay.runs === 1 ? "run" : "runs"}, ${replay.incidents_opened} ${replay.incidents_opened === 1 ? "incident" : "incidents"} from this flow against ${replay.rule_incidents} from its rules alone. Counts show runs per step and edge.${notes}`
}

const toolbar = (h: H, model: Model): Html => {
	const problems = problemsOf(model)
	const errors = Arr.filter(problems, (problem) => problem.severity === "error").length
	const warnings = problems.length - errors
	return vstack(h, { gap: "2", className: "border-b border-border-subtle px-4 py-2.5" }, [
		hstack(h, { gap: "3", justify: "between", wrap: true }, [
			segmentedSelect(h, {
				ariaLabel: "Overlay",
				size: "sm",
				value: model.overlay,
				options: [
					{ value: "edit", label: "Edit" },
					{
						value: "last_run",
						label: "Last run",
						isDisabled: model.editingId === null,
					},
					{ value: "backtest", label: "Backtest 7d" },
				],
				onChange: (overlay) => Message.ChangedOverlay({ overlay }),
			}),
			hstack(h, { gap: "2" }, [
				...(errors === 0 ? [] : [badge(h, { variant: "crit", size: "sm" }, [`${errors} to fix`])]),
				...(warnings === 0
					? []
					: [
							badge(h, { variant: "warn", size: "sm" }, [
								`${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
							]),
						]),
				button(
					h,
					{ variant: "ghost-muted", size: "xs", attributes: [h.OnClick(Message.ClickedFitView())] },
					[icon(h, "MaximizeIcon"), "Fit"],
				),
			]),
		]),
		...(model.overlay === "edit"
			? [hstack(h, { gap: "1.5", wrap: true, attributes: [h.AriaLabel("Add a step")] }, palette(h))]
			: [
					typography(h, { size: "xs", tone: "muted", as: "p" }, [
						model.overlay === "backtest"
							? backtestLine(model)
							: model.lastRun === null
								? model.isLastRunLoaded
									? "This flow has not run yet"
									: "Loading the last run…"
								: !lastRunMatchesGraph(model)
									? `The last run, ${portLabel(model.lastRun.status)}, ran on version ${model.lastRun.version}; save or revert your edits to see its steps marked here.`
									: `The last run, ${portLabel(model.lastRun.status)}: the steps it reached and the outputs it took are marked.`,
					]),
				]),
		...(model.notice === null
			? []
			: [typography(h, { size: "xs", tone: "warning", as: "p" }, [model.notice])]),
		...(model.saveFailure === null
			? []
			: [
					errorState(h, {
						failure: model.saveFailure,
						title: "Couldn't save the flow",
						variant: "inline",
					}),
				]),
	])
}

const editor = (h: H, model: Model): Html =>
	dashboardPage(
		h,
		{
			titleContent: titleOf(h, model),
			actions: headerActions(h, model),
			width: "full",
			fill: true,
			rightPanel: inspector(h, model),
			rightPanelWidth: "w-96",
		},
		[
			vstack(h, { gap: "0", className: "h-full min-h-0" }, [
				toolbar(h, model),
				h.div([h.Class("min-h-0 grow")], [flowCanvasView(h, model)]),
				// Below lg the right panel is not shown: the step settings sit under the canvas instead.
				h.div(
					[h.Class("max-h-96 shrink-0 overflow-y-auto border-t border-border-subtle lg:hidden")],
					[inspector(h, model)],
				),
			]),
		],
	)

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, _inputs, h) => {
	switch (model.load) {
		case "Missing":
			return dashboardPage(h, {}, [
				resourceNotFound(h, {
					title: "This alert flow is unavailable",
					description: "It may have been deleted, or it belongs to a different organization.",
					back: { href: flowsHref(), label: "View flows" },
				}),
			])
		case "Failed":
			return dashboardPage(h, {}, [
				model.loadFailure === null
					? skeleton(h, "h-40 w-full")
					: errorState(h, {
							failure: model.loadFailure,
							title: "Couldn't load this flow",
							onRetry: Message.ClickedRetry(),
						}),
			])
		case "Loading":
			return dashboardPage(
				h,
				{ titleContent: detailTitle(h, { kind: ["Alert flow"], title: [skeleton(h, "h-6 w-48")] }) },
				[skeleton(h, "h-96 w-full")],
			)
		case "Ready":
			return editor(h, model)
	}
})

export const flowTitle = (model: Model): string => (model.load === "Ready" ? model.name : "Alert flow")
