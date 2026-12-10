// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/settings/ingestion/rules/new` and `/:id`: the sentence form, its preview and the action bar. */
import { failureMessage } from "@maple/views/data/load-failure"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ManagersOnlyPage } from "../../../kit/FormSection"
import { draftProblems } from "./form"
import { ingestionHref } from "./hrefs"
import {
	canManage,
	type Ctx,
	currentDraft,
	editingIdOf,
	failureOf,
	IngestRuleMessage as Msg,
	isBadIdOf,
	isSessionLoaded,
} from "./model"
import { actionClause } from "./view-action"
import { conditionsClause, type H, signalsClause, type V } from "./view-form"
import { impactPanel } from "./view-impact"
import { previewPanel } from "./view-preview"

const nameRow = (h: H, v: V) =>
	HStack(h, { gap: "4", align: "end", wrap: true }).children(
		VStack(h, { gap: "1.5", shrink: true, grow: true }).children(
			Label(h).attr("for", "ingest-rule-name").children("Name"),
			Input(h, { id: "ingest-rule-name" })
				.attr("placeholder", "Drop debug logs")
				.value(v.draft.name)
				.on("input", ({ value }) => Msg.ChangedText({ part: "name", value })),
		),
		Label(h, { className: "flex h-9 items-center gap-2 text-sm font-normal" }).children(
			SwitchControl(h, {
				id: "ingest-rule-enabled",
				inputId: "ingest-rule-enabled-input",
				isChecked: v.draft.enabled,
				ariaLabel: "Enabled",
				onToggle: Msg.ToggledEnabled(),
			}),
			"Enabled",
		),
	)

const problemsList = (h: H, problems: ReadonlyArray<string>) =>
	problems.length === 0
		? HStack(h, {
				gap: "1.5",
				as: "span",
				className: typographyClass({ size: "xs", className: "text-severity-info" }),
			}).children(Icon(h, "CheckIcon", { size: 14 }), "Ready to save")
		: HStack(h, {
				gap: "1.5",
				align: "start",
				shrink: true,
				className: typographyClass({ tone: "muted", size: "xs" }),
			}).children(
				Icon(h, "CircleWarningIcon", { size: 14, className: "text-severity-warn mt-px shrink-0" }),
				h.div.children(
					h.span.children("Fix before saving:"),
					h.ul
						.attr("aria-label", "Fix before saving")
						.children(
							Arr.map(problems, (problem) =>
								h.li.key(problem).class("text-foreground").children(problem),
							),
						),
				),
			)

const ruleActionBar = (h: H, v: V) => {
	const problems = draftProblems(v.draft)
	const failure = v.model.saveFailure
	return ActionBar(h, {
		label: "Rule actions",
		className: "mt-2",
		notice:
			failure === null
				? []
				: [
						Alert(h, { variant: "crit", size: "sm" }).children(
							Icon(h, "CircleXmarkIcon"),
							AlertTitle(h).children("Couldn't save the rule"),
							AlertDescription(h).children(failureMessage(failure)),
						),
					],
		leading: [problemsList(h, problems)],
		actions: [
			LinkButton(h, { variant: "outline", size: "sm", href: ingestionHref() }, ["Cancel"]),
			Button(
				h,
				{
					size: "sm",
					isDisabled: problems.length > 0 || !canManage(v.queries),
					isLoading: v.model.isSaving,
				},
				[editingIdOf(v.props) === null ? "Create rule" : "Save changes"],
			).on("click", Msg.ClickedSave()),
		],
	})
}

const backLink = (h: H) =>
	h.div.children(LinkButton(h, { variant: "outline", href: ingestionHref() }, ["Back to ingestion"]))

export const ingestRuleView = (h: H, ctx: Ctx) => {
	const editingId = editingIdOf(ctx.props)
	const isBadId = isBadIdOf(ctx.props)
	const header = {
		title: editingId === null && !isBadId ? "New ingest rule" : "Edit ingest rule",
		description: "Drop, parse or redact telemetry before Maple stores or bills it.",
	}
	const page = { ...header, width: "settings" as const }
	if (isSessionLoaded(ctx.queries) && !canManage(ctx.queries))
		return ManagersOnlyPage(h, {
			header,
			permission: "ingest_rules:manage",
			back: { href: ingestionHref(), label: "Back to ingestion" },
		})
	if (isBadId)
		return DashboardPage(h, page, [
			Alert(h, { variant: "warn" }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children("This rule does not exist"),
			),
			backLink(h),
		])
	const rule = ctx.queries.rule
	const ruleFailure = failureOf(rule)
	if (editingId !== null && ruleFailure !== null)
		return DashboardPage(h, page, [
			ErrorState(h, { failure: ruleFailure, title: "Couldn't load the rule" }),
			backLink(h),
		])
	if (editingId !== null && !AsyncResult.isSuccess(rule))
		return DashboardPage(h, page, [
			Skeleton(h, { className: "h-10 w-full" }),
			Skeleton(h, { className: "h-80 w-full" }),
		])
	const v: V = { ...ctx, draft: currentDraft(ctx) }
	return DashboardPage(h, { ...page, gap: "lg" }, [
		...impactPanel(h, v),
		h.div
			.class("grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_380px]")
			.children(
				VStack(h, { gap: "5", shrink: true }).children(
					nameRow(h, v),
					signalsClause(h, v),
					conditionsClause(h, v),
					actionClause(h, v),
				),
				h.div.class("lg:sticky lg:top-4 lg:self-start").children(previewPanel(h, v)),
			),
		ruleActionBar(h, v),
	])
}
