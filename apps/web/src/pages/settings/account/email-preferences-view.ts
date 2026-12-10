// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Email preferences tab's view: the two digest switches, the schedule and the scope pickers. */
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldDescription, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { SaveBar } from "../../../kit/SaveBar"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { SwitchRow } from "../../../kit/SwitchRow"
import { DIGEST_DAYS, DIGEST_HOURS, type DigestKind, digestTimeZoneOptions } from "./email-preferences-data"
import {
	draftOf,
	EmailPreferencesMessage as Msg,
	type EmailPreferencesModel,
	entryOf,
	isBusy,
	isDraftDirty,
	isOpsEnabled,
	isWebEnabled,
	type PrefsReads,
} from "./EmailPreferencesTab"
import { fieldIds } from "./shared"

type H = Html.H<Msg>
type Ctx = Readonly<{ model: EmailPreferencesModel; reads: PrefsReads }>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const PreviewButton = (h: H, ctx: Ctx, digest: DigestKind) =>
	Button(
		h,
		{
			variant: "outline",
			size: "sm",
			className: "w-fit",
			isLoading: ctx.model.previewing === digest,
			isDisabled: isBusy(ctx.model),
		},
		["Preview"],
	).on("click", Msg.ClickedPreview({ digest }))

/** "Every <day> at <hour> <zone>", on the subscriber's own clock. */
const ScheduleField = (h: H, ctx: Ctx) => {
	const draft = draftOf(ctx.model, ctx.reads)
	const entry = entryOf(ctx.reads)
	const zones = digestTimeZoneOptions(
		entry?.supportedZones ?? [],
		draft.timezone,
		entry?.browserZone ?? null,
	)
	const ids = {
		...fieldIds("digest-day"),
		control: selectControlId("digest-day"),
		description: "digest-day-description",
	}
	const isDisabled = ctx.model.isSaving
	return Field(h, { state: IDLE }).children(
		FieldLabel(h, { ids, state: IDLE }).children("Schedule"),
		HStack(h, {
			gap: "2",
			align: "center",
			wrap: true,
			className: typographyClass({ size: "sm", tone: "muted" }),
		}).children(
			h.span.children("Every"),
			SelectControl(h, {
				id: "digest-day",
				className: "w-32 min-w-0",
				value: String(draft.dayOfWeek),
				isDisabled,
				ariaLabel: "Day",
				entries: Arr.map(DIGEST_DAYS, (day) => selectOption(String(day.value), day.label)),
				onChange: (value) => Msg.ChangedSchedule({ field: "dayOfWeek", value }),
			}),
			h.span.children("at"),
			SelectControl(h, {
				id: "digest-hour",
				className: "w-24 min-w-0",
				value: String(draft.sendHour),
				isDisabled,
				ariaLabel: "Time",
				entries: Arr.map(DIGEST_HOURS, (hour) => selectOption(String(hour.value), hour.label)),
				onChange: (value) => Msg.ChangedSchedule({ field: "sendHour", value }),
			}),
			SelectControl(h, {
				id: "digest-timezone",
				className: "w-48",
				value: draft.timezone,
				isDisabled,
				ariaLabel: "Time zone",
				entries: Arr.map(zones, (zone) => selectOption(zone, zone)),
				onChange: (value) => Msg.ChangedSchedule({ field: "timezone", value }),
			}),
		),
		FieldDescription(h, { ids, state: IDLE }).children(
			"Sent in your time zone. Both digests follow this schedule.",
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Changes apply from the next send, so moving the day right after a digest went out skips to next week.",
		),
	)
}

const ScopeField = (
	h: H,
	ctx: Ctx,
	options: Readonly<{ key: "namespaces" | "environments"; label: string; noun: string; plural: string }>,
) => {
	const values = draftOf(ctx.model, ctx.reads)[options.key]
	const items = AsyncResult.isSuccess(ctx.reads.facets) ? ctx.reads.facets.value[options.key] : []
	const ids = {
		control: `digest-${options.key}-input`,
		label: `digest-${options.key}-label`,
		error: `digest-${options.key}-error`,
		description: `digest-${options.key}-description`,
	}
	const state: FieldState = { ...IDLE, isFilled: values.length > 0 }
	const id = `digest-${options.key}`
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		Combobox(h, {
			key: id,
			props: { id, mode: "multiple", items, selected: values },
			// The chips mirror the draft: the combobox's own selection is replaced by the draft's.
			onEmit: (event) =>
				event._tag === "ChangedSelection"
					? Msg.ChangedScope({ key: options.key, selected: event.selected })
					: undefined,
			view: (combobox) =>
				h.div.class("sm:max-w-xs").children(
					ComboboxChipsView(h, combobox, {
						items,
						ariaLabelledBy: ids.label,
						ariaDescribedBy: ids.description,
						placeholder: values.length === 0 ? `All ${options.plural}` : `Add ${options.noun}…`,
						emptyText: `No ${options.plural} detected`,
					}),
				),
		}),
		FieldDescription(h, { ids, state }).children(`Leave empty to cover every ${options.noun}.`),
	)
}

const Preferences = (h: H, ctx: Ctx) => {
	const enabled = isOpsEnabled(ctx.reads)
	const webEnabled = isWebEnabled(ctx.reads)
	const busy = isBusy(ctx.model)
	const noEmail = entryOf(ctx.reads)?.email === null
	return [
		Panel(h, { className: "divide-y" }).children(
			SwitchRow(h, {
				id: "digest-ops",
				className: "p-4",
				icon: Icon(h, "EnvelopeIcon", { size: 18, className: "text-muted-foreground" }),
				label: "Weekly ops digest",
				description: "Errors, latency, alerts and ingest volume for the past week.",
				isChecked: enabled,
				isDisabled: busy || noEmail,
				onToggle: Msg.ToggledOps(),
			}).children(
				enabled &&
					Panel(h, { tone: "muted", padded: true, className: "gap-4" }).children(
						ScheduleField(h, ctx),
						ScopeField(h, ctx, {
							key: "namespaces",
							label: "Namespaces",
							noun: "namespace",
							plural: "namespaces",
						}),
						ScopeField(h, ctx, {
							key: "environments",
							label: "Environments",
							noun: "environment",
							plural: "environments",
						}),
						PreviewButton(h, ctx, "ops"),
					),
			),
			// Both digests share one schedule; it sits here only while the ops digest is off.
			SwitchRow(h, {
				id: "digest-web",
				className: "p-4",
				icon: Icon(h, "ChartBarTrendUpIcon", { size: 18, className: "text-muted-foreground" }),
				label: "Web analytics digest",
				description:
					"Weekly overview of visitors, top pages and AI traffic. Only sent once the browser SDK is reporting visits.",
				isChecked: webEnabled,
				isDisabled: busy || noEmail,
				onToggle: Msg.ToggledWeb(),
				before: [PreviewButton(h, ctx, "web")],
			}).children(
				!enabled &&
					webEnabled &&
					Panel(h, { tone: "muted", padded: true }).children(ScheduleField(h, ctx)),
			),
		),
		...SaveBar(h, {
			isDirty: isDraftDirty(ctx.model, ctx.reads),
			isPending: ctx.model.isSaving,
			onDiscard: Msg.ClickedDiscard(),
			onSave: Msg.ClickedSave(),
		}),
	]
}

const Recipient = (h: H, ctx: Ctx) => {
	const entry = entryOf(ctx.reads)
	return entry === null || entry.email === null
		? ["Add a primary email address to receive digests."]
		: [
				"Sent to ",
				Typography(h, { tone: "foreground" }).children(entry.email),
				...(entry.orgName === null ? [] : [` for ${entry.orgName}`]),
			]
}

export const emailPreferencesView = (h: H, ctx: Ctx) => {
	const { subscription } = ctx.reads
	const isPending =
		entryOf(ctx.reads) === null ||
		AsyncResult.isInitial(subscription) ||
		(AsyncResult.isFailure(subscription) && subscription.waiting)
	if (isPending) return AccountSectionSkeleton(h)
	return SettingsSections(h, [
		SettingsSection(
			h,
			{
				id: "account-email-preferences",
				title: "Email preferences",
				description: Recipient(h, ctx),
				framed: false,
			},
			[
				// Switches built on defaults would upsert over preferences that could not be read.
				...(AsyncResult.isFailure(subscription)
					? [
							ErrorState(h, {
								variant: "row",
								failure: Option.getOrElse(AsyncResult.error(subscription), () =>
									toLoadFailure(subscription.cause),
								),
								title: "Couldn't load your email preferences",
								onRetry: Msg.ClickedRetry(),
							}),
						]
					: AsyncResult.isSuccess(subscription)
						? Preferences(h, ctx)
						: [SkeletonList(h, { rows: 3, label: "Loading email preferences" })]),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"Unsubscribe links in each email turn the matching digest off.",
				),
			],
		),
	])
}
