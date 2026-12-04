// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The incident dialogs' shared parts: the two-step frame (Write, then Review), the end-of-window
 * choice, the component checklist, and the review's preview card and list of status changes.
 */
import {
	type StatusPageComponentId,
	StatusPageIncidentImpact,
	type StatusPageIncidentStatus,
} from "@maple/domain"
import type { View } from "effect/ui"
import { INCIDENT_STATUS_LABEL } from "@maple/status-page"
import type { Tone } from "@maple/ui/lib/tone"
import { AccentCard } from "@maple/views/kit/AccentCard"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { ChoiceCard, choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPortal,
	type DialogParts,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, Schema } from "effect"
import {
	COMPONENT_STATUS_LABEL,
	COMPONENT_STATUS_TONE,
	IMPACT_TONE,
	type StatusChange,
} from "../../../model/status-pages/shared/derive"
import { UpdateBody } from "../UpdateBody"
import type { EditorMessage as Msg } from "./messages"
import type { ComposeStep } from "./model"
import { componentsOf, type Ctx } from "./reads"
import type { H } from "./view"

type Run = View.Content<Msg> | string

/** What the public page renders in an update, so authors know before they post. */
export const MESSAGE_HINT = "Supports **bold**, *italic*, `code`, lists and links."

export const DIALOG_CLASS = "sm:max-w-160"

export const StepHeader = (
	h: H,
	id: string,
	options: Readonly<{ step: ComposeStep; title: string; description?: ReadonlyArray<Run> }>,
) =>
	DialogHeader(h, "dialog").children(
		DialogTitle(h, "dialog", id).children(options.title),
		AnswerTrail(h, {
			steps: [
				{ label: "Write", state: options.step === "write" ? "current" : "done" },
				{ label: "Review", state: options.step === "write" ? "next" : "current" },
			],
		}),
		options.description !== undefined &&
			DialogDescription(h, "dialog", id).children(
				Typography(h, { size: "xs", mono: true }).children(options.description),
			),
	)

/** A dialog drawn step by step; `content` gets the dialog's parts for its Cancel. */
export const StepDialog = <C extends View.Children<Msg>>(
	h: H,
	options: Readonly<{
		id: string
		open: boolean
		onClose: Msg
		hasDescription: boolean
		nestedDialogs?: number
		content: (dialog: DialogParts) => C
	}>,
) =>
	Dialog(h, {
		key: options.id,
		props: { id: options.id, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: DIALOG_CLASS,
				hasDescription: options.hasDescription,
				nestedDialogs: options.nestedDialogs,
			})?.children(options.content(dialog)) ?? h.text(""),
	})

const namesOf = (c: Ctx, ids: ReadonlyArray<StatusPageComponentId>): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(componentsOf(c), (component) => ids.includes(component.id)),
		(component) => component.name,
	)

export const componentNamesOf = namesOf

/** "Affects API, Webhooks", or every component at once; nothing when none is named. */
export const affectsLine = (c: Ctx, ids: ReadonlyArray<StatusPageComponentId>): ReadonlyArray<string> => {
	const names = namesOf(c, ids)
	if (names.length === 0) return []
	return [
		names.length > 1 && names.length === componentsOf(c).length
			? "Affects all components"
			: `Affects ${Arr.join(names, ", ")}`,
	]
}

export const joined = (parts: ReadonlyArray<ReadonlyArray<Run>>): ReadonlyArray<Run> =>
	Arr.flatMap(parts, (part, index) => (index === 0 ? part : [" · ", ...part]))

const isImpact = Schema.is(StatusPageIncidentImpact)

/** An impact option's dot in the Impact select. */
export const impactOptionDot = (h: H, value: string) =>
	isImpact(value) ? StatusDot(h, { tone: IMPACT_TONE[value], size: "lg" }) : undefined

const END_CHOICES = [
	{
		value: true,
		title: "Complete automatically",
		body: "Posts “The scheduled maintenance is complete.” at the end, and its components go back to operational.",
	},
	{
		value: false,
		title: "Keep it in progress until someone completes it",
		body: "For work that may run long. Past the end it stays in progress and is flagged as over time.",
	},
] as const

/** Maintenance: whether it completes on its own when the window ends or stays in progress. */
export const EndChoice = (
	h: H,
	options: Readonly<{ name: string; autoComplete: boolean; onChange: (autoComplete: boolean) => Msg }>,
) =>
	h.fieldset.class(vstackClass({ gap: "1.5" })).children(
		h.legend.class("mb-1.5 text-xs text-muted-foreground").children("When the window ends"),
		...Arr.map(END_CHOICES, (choice) =>
			ChoiceCard(
				h,
				{
					type: "radio",
					name: options.name,
					isChecked: options.autoComplete === choice.value,
					label: choice.title,
					onChange: options.onChange(choice.value),
					className: "items-start gap-3 p-3",
				},
				[
					h.span.class(
						choiceCheckClass(options.autoComplete === choice.value, false, "mt-0.5 rounded-full"),
					),
					VStack(h, { gap: "1" }).children(
						Typography(h, { size: "sm", weight: "medium" }).children(choice.title),
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(choice.body),
					),
				],
			),
		),
	)

/** The page's components as checkboxes, two columns, each with its group. */
export const ComponentChecklist = (
	h: H,
	c: Ctx,
	options: Readonly<{
		checkedIds: ReadonlyArray<StatusPageComponentId>
		idPrefix: string
		onToggle: (componentId: StatusPageComponentId) => Msg
	}>,
) => {
	const components = componentsOf(c)
	return h.fieldset.class(vstackClass({ gap: "1.5" })).children(
		h.legend.class("mb-1.5 text-xs text-muted-foreground").children("Affected components"),
		components.length === 0
			? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"The page has no components yet.",
				)
			: BorderedBox(h, {
					overflow: "hidden",
					className: "grid gap-x-4 gap-y-2 p-3 sm:grid-cols-2",
				}).children(
					Arr.map(components, (component) => {
						const inputId = `${options.idPrefix}-${component.id}`
						return Label(h, { className: "flex min-w-0 font-normal text-sm sm:text-sm" })
							.key(component.id)
							.id(labelId(inputId))
							.children(
								...Checkbox(h, {
									id: `${inputId}-root`,
									inputId,
									isChecked: options.checkedIds.includes(component.id),
									onToggle: options.onToggle(component.id),
								}),
								Typography(h, { truncate: true }).children(component.name),
								component.group !== null &&
									Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
										component.group,
									),
							)
					}),
				),
	)
}

export const ReviewSection = (h: H, title: string, body: View.Content<Msg>) =>
	VStack(h, { gap: "2", as: "section" })
		.attr("aria-label", title)
		.children(Eyebrow(h, { as: "h3" }, [title]), body)

/** The post as the page shows it: title and status, the rendered message, what it affects. */
export const PreviewCard = (
	h: H,
	options: Readonly<{
		title: string
		status: StatusPageIncidentStatus
		tone: Tone
		body: string
		meta: ReadonlyArray<Run>
	}>,
) =>
	AccentCard(h, { tone: options.tone }).children(
		HStack(h, { gap: "2", justify: "between", align: "start" }).children(
			Typography(h, { size: "sm", weight: "semibold" }).children(options.title),
			Badge(h, {
				variant: options.status === "resolved" || options.status === "completed" ? "muted" : "info",
			}).children(INCIDENT_STATUS_LABEL[options.status]),
		),
		UpdateBody(h, options.body),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(options.meta),
	)

/** The banner and each component whose status would change, before and after. */
export const ChangesList = (h: H, changes: ReadonlyArray<StatusChange>) =>
	changes.length === 0
		? Typography(h, { size: "sm", tone: "muted", as: "p" }).children("Nothing on the page changes")
		: DividedList(h, { as: "ul" }).children(
				Arr.map(changes, (change) =>
					h.li
						.key(change.componentId ?? "banner")
						.class("grid h-9 grid-cols-[7.5rem_minmax(0,1fr)] items-center gap-3 px-3")
						.children(
							Typography(h, { size: "sm", truncate: true }).children(change.label),
							HStack(h, { gap: "2", shrink: true }).children(
								Typography(h, { size: "sm", tone: "muted" }).children(
									COMPONENT_STATUS_LABEL[change.from],
								),
								Icon(h, "ArrowRightIcon", {
									size: 12,
									className: "shrink-0 text-muted-foreground",
								}),
								StatusDot(h, { tone: COMPONENT_STATUS_TONE[change.to] }),
								Typography(h, { size: "sm", weight: "medium" }).children(
									COMPONENT_STATUS_LABEL[change.to],
								),
							),
						),
				),
			)
