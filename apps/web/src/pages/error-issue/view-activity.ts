import type {
	ActorDocument,
	ErrorIssueEventDocument,
	IssueEscalationAttemptDocument,
} from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { AGENT_ACCENT, TONE_FILL } from "@maple/ui/lib/tone"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Order, String as Str } from "effect"
import type { MarkdownDocument } from "../../kit/markdown-document"
import type { MdChild } from "../../kit/markdown-fold"
import { type MdOverrides, MessageResponse } from "../../kit/MessageResponse"
import { type ActorIdentity, resolveActorIdentity } from "../../kit/issue-actor"
import { ComposerPanel } from "../../kit/ComposerPanel"
import { IdentityAvatar } from "../../kit/IssueActor"
import { comboTokens, type Platform } from "../../root/shell/shortcuts"
import {
	DOT_CLASS,
	EVENT_LABEL,
	isContinuation,
	MESSAGE_TYPES,
	MESSAGE_VERB,
	renderPayload,
} from "./activity-format"
import { IssueMessage } from "./messages"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { Badge, Kbd, KbdGroup, SubtleSeparator } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

/** Rows mounted before "Show earlier". */
const RECENT_ITEMS = 50

type H = Html.H<IssueMessage>
type Clock = Readonly<{ nowMs: number; timeZone: string }>
type MarkdownLookup = (text: string) => MarkdownDocument | null
type Item =
	| Readonly<{ kind: "event"; createdAt: string; event: ErrorIssueEventDocument }>
	| Readonly<{ kind: "escalation"; createdAt: string; escalation: IssueEscalationAttemptDocument }>

/** Preserve single newlines typed in comments as explicit `<br>` breaks. */
const commentText = (h: H, value: string): MdChild<IssueMessage> => {
	if (!Str.includes("\n")(value)) return value
	return h.span(Arr.flatMap(Str.split("\n")(value), (line, index) => (index === 0 ? [line] : [h.br, line])))
}

const commentMarkdownOverrides =
	(h: H): MdOverrides<IssueMessage> =>
	() => ({
		Text: ({ value }) => commentText(h, value),
	})

const ITEM = "group/row grid grid-cols-[4.25rem_1.75rem_minmax(0,1fr)] gap-x-3"
const MESSAGE_ITEM = `${ITEM} first:pt-0`
const STAMP =
	"py-3 text-right text-2xs leading-5 whitespace-nowrap tabular-nums text-muted-foreground transition-opacity"

const rail = (h: H, marker: View.Content<IssueMessage>) =>
	HStack(h, { align: "stretch", justify: "center", as: "span", className: "relative h-full" }).children(
		SubtleSeparator(h, "vertical", "h-full group-last/row:h-5"),
		HStack(h, {
			align: "stretch",
			justify: "center",
			as: "span",
			className: "absolute top-2.5",
		}).children(marker),
	)

const dot = (h: H, className: string) =>
	StatusDot(h, { tone: "custom", size: "xl", className: cn("mt-1 ring-2 ring-background", className) })

const stamp = (h: H, value: string, clock: Clock, className = STAMP) =>
	RelativeTime(h, { value, ...clock, className })

const ledgerRow = (
	h: H,
	clock: Clock,
	createdAt: string,
	dotClass: string,
	head: ReadonlyArray<View.Content<IssueMessage>>,
	body: string | null,
) =>
	h.li
		.class(ITEM)
		.children(
			stamp(h, createdAt, clock),
			rail(h, dot(h, dotClass)),
			h.div
				.class("min-w-0 py-2.5")
				.children(
					HStack(h, { align: "center", wrap: true, className: "gap-x-2 gap-y-1 text-sm" }).children(
						head,
					),
					body
						? [
								h.div
									.class(
										"mt-1 whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]",
									)
									.children(body),
							]
						: [],
				),
		)

const escalationRow = (h: H, escalation: IssueEscalationAttemptDocument, clock: Clock) => {
	const destinations = Arr.join(
		Arr.map(
			escalation.deliveries,
			(delivery) => `${delivery.destinationName ?? delivery.destinationId}: ${delivery.status}`,
		),
		", ",
	)
	const body =
		destinations ||
		(escalation.skipReason === null || escalation.skipReason === undefined
			? ""
			: Str.replaceAll("_", " ")(escalation.skipReason)) ||
		countLabel(escalation.attempts, "delivery attempt")
	return ledgerRow(
		h,
		clock,
		escalation.createdAt,
		TONE_FILL.warn,
		[
			Typography(h, { tone: "foreground", weight: "medium" }).children("Escalation"),
			Typography(h, { size: "2xs", tone: "muted", mono: true, className: "capitalize" }).children(
				escalation.severity,
				" · ",
				escalation.status,
			),
		],
		body,
	)
}

const authorLabel = (h: H, actor: ActorDocument | null): ReadonlyArray<View.Content<IssueMessage>> => {
	if (actor === null) return []
	const identity = resolveActorIdentity(actor)
	return [
		HStack(h, {
			as: "span",
			inline: true,
			gap: "1",
			className: cn(
				"text-2xs",
				identity.kind === "agent" ? AGENT_ACCENT.text : "text-muted-foreground",
			),
		})
			.attr("title", !(identity.detail === null) ? identity.detail : undefined)
			.children(IdentityAvatar(h, identity), identity.name),
	]
}

const messageRow = (
	h: H,
	event: ErrorIssueEventDocument,
	identity: ActorIdentity | null,
	body: string,
	isContinued: boolean,
	clock: Clock,
	markdown: MarkdownLookup,
) => {
	const isAgent = identity?.kind === "agent"
	const verb = MESSAGE_VERB[event.type]
	return h.li.class(MESSAGE_ITEM).children(
		stamp(
			h,
			event.createdAt,
			clock,
			cn(STAMP, isContinued && "opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100"),
		),
		rail(
			h,
			isContinued
				? h.span.attr("aria-hidden", "true")
				: identity !== null
					? IdentityAvatar(h, identity, "md", "relative ring-2 ring-background")
					: // EUI-TODO: no Effect UI kit port of `identityAvatar` (page/kit/issue-actor) yet: port it to the kit first

						dot(h, "bg-muted-foreground"),
		),
		h.div.class(cn("min-w-0", isContinued ? "pb-2.5" : "pt-1 pb-2.5")).children(
			isContinued
				? []
				: [
						HStack(h, { align: "baseline", wrap: true, className: "gap-x-2 gap-y-0.5" }).children(
							Typography(h, { size: "sm", tone: "foreground", weight: "medium" }).children(
								identity?.name ?? "Unknown",
							),
							isAgent
								? [
										Badge(h, {
											pill: true,
											size: "xs",
											mono: true,
											weight: "normal",
											variant: "agent",
										})
											.attr("title", identity?.detail ? identity.detail : undefined)
											.children(identity?.detail ?? "agent"),
									]
								: [],
							verb ? [Typography(h, { size: "xs", tone: "muted" }).children(verb)] : [],
						),
					],
			h.div
				.class(
					cn(
						"mt-1.5 max-w-prose overflow-x-auto rounded-md border px-3 py-2 text-sm",
						isAgent ? AGENT_ACCENT.surface : "border-border-subtle bg-surface-sunken",
					),
				)
				.children(
					MessageResponse(
						h,
						markdown(body),
						body,
						"font-prose text-sm leading-relaxed",
						undefined,
						commentMarkdownOverrides(h),
					),
				),
		),
	)
}

const eventRow = (
	h: H,
	event: ErrorIssueEventDocument,
	previous: Item | undefined,
	clock: Clock,
	markdown: MarkdownLookup,
) => {
	const body = renderPayload(event)
	if (MESSAGE_TYPES.has(event.type) && body) {
		const before = previous?.kind === "event" ? previous.event : null
		const identity = event.actor === null ? null : resolveActorIdentity(event.actor)
		return messageRow(h, event, identity, body, isContinuation(before, event), clock, markdown)
	}
	return ledgerRow(
		h,
		clock,
		event.createdAt,
		DOT_CLASS[event.type],
		[
			Typography(h, { tone: "foreground", weight: "medium" }).children(EVENT_LABEL[event.type]),
			...(event.fromState && event.toState
				? [
						Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
							event.fromState,
							" → ",
							event.toState,
						),
					]
				: []),
			...authorLabel(h, event.actor),
		],
		body,
	)
}

/** Oldest first: a conversation with the composer at its foot. */
export const IssueTimeline = (
	h: H,
	events: ReadonlyArray<ErrorIssueEventDocument>,
	escalations: ReadonlyArray<IssueEscalationAttemptDocument>,
	clock: Clock,
	isShowingEarlier: boolean,
	markdown: MarkdownLookup = () => null,
) => {
	const unsorted: ReadonlyArray<Item> = [
		...Arr.map(events, (event): Item => ({ kind: "event", createdAt: event.createdAt, event })),
		...Arr.map(escalations, (escalation): Item => ({
			kind: "escalation",
			createdAt: escalation.createdAt,
			escalation,
		})),
	]
	const items = Arr.sort(
		unsorted,
		Order.mapInput(Order.Number, (item: Item) => toEpochMs(item.createdAt)),
	)
	if (items.length === 0)
		return EmptyMessage(h, { dashed: true, className: "py-10" }).children(
			Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "p" }).children(
				"No activity yet",
			),
			h.p
				.class("mt-1 text-xs")
				.children("Comments from your team and notes from agents working this issue land here."),
		)
	// A busy thread mounts its recent rows; the earlier ones wait behind one button.
	const hiddenCount = isShowingEarlier
		? 0
		: Num.ReducerMax.combine(0, Num.subtract(items.length, RECENT_ITEMS))
	return h.ol.class("flex flex-col").children(
		hiddenCount > 0
			? [
					HStack(h, { align: "stretch", justify: "center", as: "li", className: "pb-2" }).children(
						Button(h, { variant: "ghost", size: "sm" }, [
							"Show ",
							countLabel(hiddenCount, "earlier event"),
						]).on("click", IssueMessage.ClickedShowEarlier()),
					),
				]
			: [],
		Arr.map(items.slice(hiddenCount), (item, offset) =>
			item.kind === "escalation"
				? escalationRow(h, item.escalation, clock)
				: eventRow(
						h,
						item.event,
						items[Num.decrement(Num.sum(hiddenCount, offset))],
						clock,
						markdown,
					),
		),
	)
}

const participantStrip = (
	h: H,
	participants: ReadonlyArray<ActorDocument>,
): ReadonlyArray<View.Content<IssueMessage>> => {
	const identities = Arr.map(
		Arr.dedupeWith(participants, (a, b) => a.id === b.id),
		resolveActorIdentity,
	)
	if (identities.length === 0) return []
	const shown = identities.slice(0, 5)
	const overflow = Num.subtract(identities.length, shown.length)
	const agentCount = Arr.filter(identities, (identity) => identity.kind === "agent").length
	return [
		HStack(h, {
			gap: "2",
			align: "center",
			className: typographyClass({ size: "xs", tone: "muted", className: "px-1" }),
		}).children(
			HStack(h, { align: "stretch", as: "span", className: "-space-x-1.5" }).children(
				Arr.map(shown, (identity) => IdentityAvatar(h, identity, "sm", "ring-2 ring-background")),
			),
			overflow > 0 ? [Typography(h, { numeric: true }).children(`+${overflow}`)] : [],
			h.span(
				countLabel(identities.length, "participant"),
				agentCount > 0 ? [` · ${countLabel(agentCount, "agent")}`] : [],
			),
		),
	]
}

/** The composer; self-hosted has no directory, so no "me" avatar. */
export const CommentComposer = (
	h: H,
	options: Readonly<{
		draft: string
		isPosting: boolean
		participants: ReadonlyArray<ActorDocument>
		/** Commenting is triage: a viewer without it keeps the participants and gets no box. */
		canComment: boolean
		platform: Platform
	}>,
) => {
	const canSubmit = !options.isPosting && Str.trim(options.draft).length > 0
	const submitKeys = comboTokens({ modifiers: ["Mod"], key: "Enter" }, options.platform)
	if (!options.canComment)
		return h.div.class(cn("space-y-2", "mt-6")).children(participantStrip(h, options.participants))
	return h.div.class(cn("space-y-2", "mt-6")).children(
		participantStrip(h, options.participants),
		ComposerPanel(h, { isPosting: options.isPosting }).children(
			Spaced(h, { space: "2", fill: true }).children(
				Textarea(h, {
					id: "comment-input",
					isUnstyled: true,
					isDisabled: options.isPosting,
					controlClassName:
						"max-h-80 min-h-11 resize-none px-0 py-0 text-base sm:text-sm leading-relaxed placeholder:text-muted-foreground",
				})
					.attr("placeholder", "Context, findings, links… markdown supported")
					.value(options.draft)
					.on("input", ({ value }) => IssueMessage.ChangedCommentDraft({ value }))
					.on(
						"keydown",
						({ key, meta, ctrl }) =>
							Option.getOrUndefined(
								key === "Enter" && (meta || ctrl)
									? Option.some(IssueMessage.ClickedComment())
									: Option.none(),
							),
						{ preventDefault: true },
					),
				HStack(h, {
					gap: "3",
					align: "center",
					justify: "between",
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(
					KbdGroup(h).children(
						...Arr.map(submitKeys, (token) => Kbd(h).children(token)),
						h.span.class("ml-1").children("to comment"),
					),
					Button(h, { size: "sm", isDisabled: !canSubmit, isLoading: options.isPosting }, [
						"Comment",
					]).on("click", IssueMessage.ClickedComment()),
				),
			),
		),
	)
}
