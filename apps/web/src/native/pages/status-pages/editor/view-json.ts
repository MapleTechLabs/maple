// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Settings > Advanced: the page as one document to copy, and for admins an editor that applies it. */
import type { StatusPageConfigChanges } from "@maple/domain/http/v2"
import { failureMessage } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, Result } from "effect"
import { formatConfig, problemText } from "../../../../page/status-pages/editor/config-json"
import { GatedControl } from "../../../kit/GatedControl"
import { canApply, draftOf } from "./domain-json"
import { EditorMessage as Msg } from "./messages"
import { canManage, configOf, type Ctx, grantsModel, isSettingsDirty } from "./reads"
import type { H } from "./view"

const Code = (h: H, text: string) => h.code.class(typographyClass({ size: "xs", mono: true })).children(text)

const Intro = (h: H) =>
	Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
		"The page's settings, theme and components as one document, without incidents. Same document as ",
		Code(h, "GET /v2/status_pages/{id}/config"),
		" and the MCP tool ",
		Code(h, "get_status_page_config"),
		". Applying it replaces the page: a component without an ",
		Code(h, "id"),
		" is added, one left out is deleted, and list order is display order.",
	)

const changeRows = (changes: StatusPageConfigChanges): ReadonlyArray<readonly [string, string]> => [
	...(changes.fields.length === 0 ? [] : [["Fields changed", Arr.join(changes.fields, ", ")] as const]),
	...(changes.created.length === 0
		? []
		: [["Components to create", Arr.join(changes.created, ", ")] as const]),
	...(changes.updated.length === 0
		? []
		: [["Components to update", Arr.join(changes.updated, ", ")] as const]),
	...(changes.deleted.length === 0
		? []
		: [["Components to delete", Arr.join(changes.deleted, ", ")] as const]),
	...(changes.reordered ? [["Order", "Components change order"] as const] : []),
]

const Summary = (h: H, changes: StatusPageConfigChanges) => {
	const rows = changeRows(changes)
	return Panel(h, {}).children(
		PanelHeader(h, { title: "Changes" }),
		PanelBody(h, "p-4").children(
			rows.length === 0
				? Typography(h, { size: "sm", tone: "muted", as: "p" }).children("No changes yet")
				: h.dl
						.class("grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-sm")
						.children(
							Arr.flatMap(rows, ([term, detail]) => [
								h.dt.class("text-muted-foreground").children(term),
								h.dd.class("text-foreground").children(detail),
							]),
						),
		),
	)
}

const ReadView = (h: H, c: Ctx, text: string) =>
	Panel(h, {}).children(
		PanelHeader(h, {
			title: "status-page.json",
			action: HStack(h, { gap: "2" }).children(
				CopyButton(h, {
					key: "status-page-json-copy",
					props: {
						value: text,
						label: "config JSON",
						idleLabel: "Copy",
						variant: "outline",
						size: "sm",
					},
				}),
				GatedControl(h, grantsModel(c), "status_pages:edit", (isDisabled) =>
					Button(h, { size: "sm", variant: "outline", isDisabled }, [
						Icon(h, "PencilIcon"),
						"Edit JSON",
					]).on("click", Msg.ClickedEditJson()),
				),
			),
		}),
		h.pre
			.attrs({
				"aria-label": "Status page config",
				class: "max-h-[70vh] overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground",
			})
			.children(text),
	)

const EditView = (h: H, c: Ctx, draft: string) => {
	const parsed = draftOf(c)
	const problem = Option.flatMap(parsed, (result) => Result.getFailure(result))
	const changes = Option.flatMap(parsed, (result) =>
		Option.map(Result.getSuccess(result), (value) => value.changes),
	)
	const isApplying = c.model.isApplyingJson
	return VStack(h, { gap: "4" }).children(
		isSettingsDirty(c) &&
			Alert(h, { variant: "warn", size: "sm" }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children("Unsaved settings"),
				AlertDescription(h).children(
					"The Settings tab has unsaved edits. Save or discard them before applying JSON.",
				),
			),
		VStack(h, { gap: "1.5" }).children(
			Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
				.attr("for", "status-page-json")
				.children("Config JSON"),
			Textarea(h, {
				id: "status-page-json",
				isDisabled: isApplying,
				controlClassName: "min-h-[28rem] font-mono text-xs leading-relaxed",
			})
				.attrs({
					rows: "28",
					spellcheck: "false",
					autocapitalize: "off",
					"aria-invalid": Option.isSome(problem) ? "true" : undefined,
					"aria-describedby": Option.isSome(problem) ? "status-page-json-error" : undefined,
				})
				.value(draft)
				.on("input", ({ value }) => Msg.ChangedJson({ value })),
		),
		Option.match(problem, {
			onSome: (value) =>
				h.div
					.id("status-page-json-error")
					.children(
						Alert(h, { variant: "crit", size: "sm" }).children(
							Icon(h, "CircleXmarkIcon"),
							AlertTitle(h).children(
								value._tag === "Syntax" ? "Invalid JSON" : "Not a valid page config",
							),
							AlertDescription(h).children(
								Typography(h, { size: "xs", mono: true }).children(problemText(value)),
							),
						),
					),
			onNone: () => Option.match(changes, { onSome: (value) => Summary(h, value), onNone: () => null }),
		}),
		c.model.jsonFailure !== null &&
			Alert(h, { variant: "crit", size: "sm" }).children(
				Icon(h, "CircleXmarkIcon"),
				AlertTitle(h).children("Couldn't apply the config"),
				AlertDescription(h).children(failureMessage(c.model.jsonFailure)),
			),
		HStack(h, { gap: "2", justify: "end" }).children(
			Button(h, { size: "sm", variant: "ghost", isDisabled: isApplying }, ["Reset"]).on(
				"click",
				Msg.ClickedResetJson(),
			),
			Button(h, { size: "sm", variant: "outline", isDisabled: isApplying }, ["Cancel"]).on(
				"click",
				Msg.ClickedCancelJson(),
			),
			Button(h, { size: "sm", isLoading: isApplying, isDisabled: !canApply(c) }, ["Apply"]).on(
				"click",
				Msg.ClickedApplyJson(),
			),
		),
	)
}

export const JsonTab = (h: H, c: Ctx) =>
	Option.match(configOf(c), {
		onNone: () => h.text(""),
		onSome: (current) =>
			VStack(h, { gap: "4", className: "max-w-4xl" }).children(
				Intro(h),
				canManage(c) && c.model.jsonEdit !== null
					? EditView(h, c, c.model.jsonEdit.draft)
					: ReadView(h, c, formatConfig(current)),
			),
	})
