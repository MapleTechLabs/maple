// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sticky bar: the rule in one sentence, what is still missing, and Cancel / Save. */
import { pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { diffRuleForms } from "@maple/web-data/alerts/preview-insights"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { describeRuleCondition, saveIssues } from "./derive"
import { alertsHref } from "../../../kit/alert-links"
import { DottedLinkButton } from "../../../kit/QuietButtons"
import { RuleEditorMessage as Msg } from "./messages"
import type { EditorView, H } from "./view-state"

const MAX_VISIBLE_ISSUES = 3
const ISSUES_TOOLTIP_ID = "alert-rule-issues"

/** The "details" trigger and its tooltip: every issue, one per line. */
const IssuesDetails = (h: H, issues: ReadonlyArray<string>) =>
	Tooltip(h, {
		key: ISSUES_TOOLTIP_ID,
		props: { id: ISSUES_TOOLTIP_ID },
		view: (tooltip) =>
			h.span
				.class("contents")
				.children(
					tooltip.trigger(DottedLinkButton(h, "details")),
					TooltipPortal(h, tooltip)?.children(
						h.ul
							.class("space-y-0.5 text-xs")
							.children(...Arr.map(issues, (issue) => h.li.key(issue).children(`• ${issue}`))),
					) ?? null,
				),
	})

/** A blocker as a jump link: it opens the blocker's card and focuses its field. */
const IssueLink = (h: H, issue: string) =>
	Button(h, { variant: "link", size: "xs", className: "h-9 px-0 sm:h-7" }, [issue])
		.key(issue)
		.on("click", Msg.ClickedIssue({ issue }))

/** One state at a time: nothing to save, ready, or what to fix, each a jump to its field. */
const ValidationSummary = (h: H, issues: ReadonlyArray<string>, isClean: boolean) => {
	if (issues.length > 0) {
		const visible = issues.slice(0, MAX_VISIBLE_ISSUES)
		const hiddenCount = Num.subtract(issues.length, visible.length)
		return HStack(h, {
			align: "center",
			wrap: true,
			shrink: true,
			className: "gap-x-1.5 gap-y-0.5",
		}).children(
			Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-warn" }),
			Typography(h, { size: "xs", tone: "muted" }).children("Fix before saving:"),
			...Arr.flatMap(visible, (issue, index) => [
				IssueLink(h, issue),
				...(index < Num.decrement(visible.length)
					? [
							Typography(h, { size: "xs", tone: "muted", className: "-ml-1.5" })
								.attr("aria-hidden", "true")
								.children(","),
						]
					: []),
			]),
			...(hiddenCount > 0
				? [
						Typography(h, { size: "xs", tone: "muted" }).children(`+${hiddenCount} more`),
						IssuesDetails(h, issues),
					]
				: []),
		)
	}
	if (isClean) return Typography(h, { size: "xs", tone: "muted", as: "p" }).children("No changes")
	return HStack(h, {
		gap: "1.5",
		as: "span",
		className: typographyClass({ size: "xs", className: "text-severity-info" }),
	}).children(Icon(h, "CheckIcon", { size: 14 }), "Ready to save")
}

export const ActionBarView = (h: H, v: EditorView) => {
	const form = v.form
	const model = v.model
	// Unsaved field changes while editing, `null` on a new rule.
	const changeCount = model.savedForm === null ? null : diffRuleForms(model.savedForm, form).length
	const issues = saveIssues(form, v.timing, v.isDefault)
	const isEditing = model.editingRuleId !== null
	const summary = describeRuleCondition(form, v.isDefault)
	return ActionBar(h, {
		label: "Rule actions",
		className: cn("mx-auto mt-6 w-full", "max-w-[1400px]"),
		leading: [
			...(isEditing
				? []
				: [
						Button(h, { variant: "ghost", size: "sm", className: "hidden sm:inline-flex" }, [
							Icon(h, "SquareTerminalIcon"),
							"Templates",
						]).on("click", Msg.ClickedShowTemplates()),
					]),
			VStack(h, { gap: "0.5", shrink: true }).children(
				// A phone wraps the sentence onto a second line; from `sm` it is one line.
				Typography(h, {
					size: "sm",
					tone: "foreground",
					as: "p",
					className: "line-clamp-2 sm:line-clamp-1",
				})
					.attr("title", summary)
					.children(summary),
				ValidationSummary(h, issues, changeCount === 0),
			),
		],
		actions: [
			...(changeCount === null || changeCount === 0
				? []
				: [
						Typography(h, { size: "xs", tone: "muted", className: "hidden sm:inline" }).children(
							`${changeCount} unsaved ${pluralize(changeCount, "change")}`,
						),
					]),
			LinkButton(h, { variant: "outline", size: "sm", href: alertsHref({}, "rules") }, ["Cancel"]),
			Button(
				h,
				{
					size: "sm",
					// With something missing the press is a save attempt: it shows what to fix.
					isDisabled: changeCount === 0,
					isLoading: model.isSaving,
				},
				[Icon(h, "FloppyDiskIcon"), isEditing ? "Save changes" : "Create rule"],
			).on("click", Msg.ClickedSave()),
		],
	})
}
