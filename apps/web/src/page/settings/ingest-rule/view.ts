import { AsyncData, Submodel } from "foldkit"
import type { Html } from "foldkit/html"
import { failureMessage } from "@maple/views/data/load-failure"
import { actionBar } from "@maple/views/ui/action-bar"
import { alert, alertDescription, alertTitle } from "@maple/views/ui/alert"
import { button, linkButton } from "@maple/views/ui/button"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { input } from "@maple/views/ui/input"
import { label } from "@maple/views/ui/label"
import { skeleton } from "@maple/views/ui/skeleton"
import { switchControl } from "@maple/views/ui/switch"
import type { PageViewInputs } from "../../contract"
import { type DashboardPageOptions, dashboardPage } from "../../kit/dashboard-page"
import { managersOnlyPage } from "../../kit/form-section"
import { draftProblems } from "../../../native/pages/settings/ingest-rule/form"
import { ingestionHref } from "../../../native/pages/settings/ingest-rule/hrefs"
import { Message } from "./message"
import { canManage, type Model } from "./model"
import { actionClause } from "./view-action"
import { conditionsClause, type H, signalsClause } from "./view-form"
import { impactPanel } from "./view-impact"
import { previewPanel } from "./view-preview"
import { typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"

// `/settings/ingestion/rules/new` and `/:id`: the sentence form, its preview and the action bar.

const nameRow = (h: H, model: Model): Html =>
	hstack(h, { gap: "4", align: "end", wrap: true }, [
		vstack(h, { gap: "1.5", shrink: true, grow: true }, [
			label(h, { attributes: [h.For("ingest-rule-name")] }, ["Name"]),
			input(h, {
				id: "ingest-rule-name",
				attributes: [
					h.Value(model.draft.name),
					h.Placeholder("Drop debug logs"),
					h.OnInput((value) => Message.ChangedText({ part: "name", value })),
				],
			}),
		]),
		label(h, { className: "flex h-9 items-center gap-2 text-sm font-normal" }, [
			...switchControl(h, {
				id: "ingest-rule-enabled",
				inputId: "ingest-rule-enabled-input",
				isChecked: model.draft.enabled,
				ariaLabel: "Enabled",
				onToggle: Message.ToggledEnabled(),
			}),
			"Enabled",
		]),
	])

const problemsList = (h: H, problems: ReadonlyArray<string>): Html =>
	problems.length === 0
		? hstack(
				h,
				{
					gap: "1.5",
					as: "span",
					className: typographyClass({ size: "xs", className: "text-severity-info" }),
				},
				[icon(h, "CheckIcon", { size: 14 }), "Ready to save"],
			)
		: hstack(
				h,
				{
					gap: "1.5",
					align: "start",
					shrink: true,
					className: typographyClass({ tone: "muted", size: "xs" }),
				},
				[
					icon(h, "CircleWarningIcon", {
						size: 14,
						className: "text-severity-warn mt-px shrink-0",
					}),
					h.div(
						[],
						[
							h.span([], ["Fix before saving:"]),
							h.ul(
								[h.AriaLabel("Fix before saving")],
								Arr.map(problems, (problem) =>
									h.li([h.Key(problem), h.Class("text-foreground")], [problem]),
								),
							),
						],
					),
				],
			)

const ruleActionBar = (h: H, model: Model): Html => {
	const problems = draftProblems(model.draft)
	return actionBar(h, {
		label: "Rule actions",
		className: "mt-2",
		notice:
			model.saveFailure === null
				? []
				: [
						alert(h, { variant: "crit", size: "sm" }, [
							icon(h, "CircleXmarkIcon"),
							alertTitle(h, ["Couldn't save the rule"]),
							alertDescription(h, [failureMessage(model.saveFailure)]),
						]),
					],
		leading: [problemsList(h, problems)],
		actions: [
			linkButton(h, { variant: "outline", size: "sm", href: ingestionHref() }, ["Cancel"]),
			button(
				h,
				{
					size: "sm",
					isDisabled: problems.length > 0 || !canManage(model),
					isLoading: model.isSaving,
					attributes: [h.OnClick(Message.ClickedSave())],
				},
				[model.editingId === null ? "Create rule" : "Save changes"],
			),
		],
	})
}

const backLink = (h: H) =>
	h.div([], [linkButton(h, { variant: "outline", href: ingestionHref() }, ["Back to ingestion"])])

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, _inputs, h) => {
	const header = {
		title: model.editingId === null && !model.isBadId ? "New ingest rule" : "Edit ingest rule",
		description: "Drop, parse or redact telemetry before Maple stores or bills it.",
	}
	const page = { ...header, width: "settings" } satisfies DashboardPageOptions
	if (model.isSessionLoaded && !canManage(model))
		return managersOnlyPage(h, {
			header,
			permission: "ingest_rules:manage",
			back: { href: ingestionHref(), label: "Back to ingestion" },
		})
	if (model.isBadId)
		return dashboardPage(h, page, [
			alert(h, { variant: "warn" }, [
				icon(h, "CircleWarningIcon"),
				alertTitle(h, ["This rule does not exist"]),
			]),
			backLink(h),
		])
	if (AsyncData.isFailure(model.existing))
		return dashboardPage(h, page, [
			errorState(h, { failure: model.existing.error, title: "Couldn't load the rule" }),
			backLink(h),
		])
	if (model.editingId !== null && !AsyncData.isSuccess(model.existing))
		return dashboardPage(h, page, [skeleton(h, "h-10 w-full"), skeleton(h, "h-80 w-full")])
	return dashboardPage(h, { ...page, gap: "lg" }, [
		...impactPanel(h, model),
		h.div(
			[h.Class("grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_380px]")],
			[
				vstack(h, { gap: "5", shrink: true }, [
					nameRow(h, model),
					signalsClause(h, model),
					conditionsClause(h, model),
					actionClause(h, model),
				]),
				h.div([h.Class("lg:sticky lg:top-4 lg:self-start")], [previewPanel(h, model)]),
			],
		),
		ruleActionBar(h, model),
	])
})
