// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { ListEmpty } from "../../../kit/ListEmpty"
import type { AlertMaintenanceWindowId } from "@maple/domain/http"
import type { V2AlertMaintenanceWindow, V2AlertSilence } from "@maple/domain/http/v2"
import { Option, Array as Arr } from "effect"
import { AsyncData } from "foldkit"
import { windowIdOfParam } from "../../../../page/alerts/shared/maintenance-windows"
import {
	endsAtMs,
	formatSilenceRange,
	formatSilenceTime,
	isCancelledSilence,
	silenceScopeParts,
	silenceStatusAt,
	startsAtMs,
} from "../../../../page/alerts/shared/silences"
import { HubMessage as Message } from "./messages"
import { type Model } from "./model"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { GatedControl } from "@/native/kit/GatedControl"
import { SectionHeading } from "@/native/kit/SectionHeading"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

/** Ended silences stay listed for a week, so a recent maintenance window is still visible. */
const ENDED_VISIBLE_MS = 7 * 24 * 60 * 60_000

const silencesEmptyState = (h: H) =>
	ListEmpty(h, {
		icon: "BellSlashIcon",
		title: "No silences yet",
		description: [
			"Silence a rule, a service or an environment during a deploy or a planned migration. Rules keep checking and incidents still open, but no one is paged.",
		],
		docs: "incidents",
	})

const windowText = (silence: V2AlertSilence, nowMs: number, timeZone: string): string => {
	const status = silenceStatusAt(silence, nowMs)
	const end = formatSilenceTime(endsAtMs(silence), nowMs, timeZone)
	return status === "active"
		? `Until ${end}`
		: status === "scheduled"
			? formatSilenceRange(startsAtMs(silence), endsAtMs(silence), nowMs, timeZone)
			: isCancelledSilence(silence)
				? `Cancelled ${end}`
				: `Ended ${end}`
}

const silenceRow = (
	h: H,
	model: Model,
	silence: V2AlertSilence,
	options: Readonly<{
		nowMs: number
		timeZone: string
		ruleName: (id: string) => string
		rulesLoaded: boolean
		windowName: (id: AlertMaintenanceWindowId) => string
	}>,
) => {
	const status = silenceStatusAt(silence, options.nowMs)
	const isEnding = model.endingSilenceIds.includes(silence.id)
	return ListRow(h, {
		as: "li",
		leading: Icon(h, "BellSlashIcon", { size: 16 }),
		title: h.span.attr("title", silence.reason).children(silence.reason),
		meta: Arr.join(
			[
				windowText(silence, options.nowMs, options.timeZone),
				// Rule names wait for the rules to sync rather than read as a bare "rule".
				...silenceScopeParts(
					options.rulesLoaded ? silence.matchers : { ...silence.matchers, rule_ids: [] },
					options.ruleName,
				),
				// Until rules sync, a rule-scoped silence still says it covers rules.
				...(options.rulesLoaded || (silence.matchers.rule_ids ?? []).length === 0
					? []
					: [
							(silence.matchers.rule_ids ?? []).length === 1
								? "1 rule"
								: `${(silence.matchers.rule_ids ?? []).length} rules`,
						]),
			],
			" · ",
		),
		trailing:
			// A maintenance window owns its silences; they end or change only through the window.
			status !== "ended" && silence.maintenance_window_id !== null
				? [
						Badge(h, { variant: "outline" })
							.attr("title", "Change it from the Maintenance tab")
							.children(
								Icon(h, "CalendarIcon"),
								Typography(h, {
									as: "span",
									truncate: true,
									className: "min-w-0 max-w-40",
								}).children(
									`Managed by ${options.windowName(silence.maintenance_window_id)}`,
								),
							),
					]
				: status !== "ended"
					? [
							GatedControl(h, model, "alerts:manage", (isLocked) =>
								Button(
									h,
									{ size: "sm", variant: "outline", isDisabled: isLocked || isEnding },
									[status === "scheduled" ? "Cancel" : "End now"],
								).on("click", Message.ClickedEndSilence({ silenceId: silence.id })),
							),
						]
					: status === "ended"
						? [
								Badge(h, { variant: "outline" }).children(
									isCancelledSilence(silence) ? "Cancelled" : "Ended",
								),
							]
						: [],
	})
}

const section = (
	h: H,
	model: Model,
	title: string,
	silences: ReadonlyArray<V2AlertSilence>,
	options: Readonly<{
		nowMs: number
		timeZone: string
		ruleName: (id: string) => string
		rulesLoaded: boolean
		windowName: (id: AlertMaintenanceWindowId) => string
	}>,
): ReadonlyArray<View.Content<Message>> =>
	silences.length === 0
		? []
		: [
				VStack(h, { gap: "2" }).children(
					SectionHeading(h, { title, count: String(silences.length) }),
					BorderedBox(h, { overflow: "hidden" }).children(
						DividedList(h, { as: "ul", bordered: false }).children(
							Arr.map(silences, (silence) => silenceRow(h, model, silence, options)),
						),
					),
				),
			]

/** A window's name; "a maintenance window" until the windows load, or once it is deleted. */
const nameOfWindow = (
	windows: ReadonlyArray<V2AlertMaintenanceWindow>,
	id: AlertMaintenanceWindowId,
): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(windows, (window) => window.id === id),
			(window) => window.name,
		),
		() => "a maintenance window",
	)

const windowOccurrencesEmpty = (h: H) =>
	ListEmpty(h, {
		icon: "CalendarIcon",
		title: "No occurrences listed",
		description: [
			"Each occurrence is written as a silence up to 48 hours before it starts, and stays listed for a week after it ends.",
		],
	})

const loaded = (
	h: H,
	model: Model,
	silences: ReadonlyArray<V2AlertSilence>,
	nowMs: number,
	timeZone: string,
) => {
	const rules = model.rules ?? []
	const ruleName = (id: string): string =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(rules, (rule) => rule.id === id),
				(rule) => rule.name,
			),
			() => "deleted rule",
		)
	const windows = Option.getOrElse(AsyncData.getData(model.windows.data), () => [])
	const windowName = (id: AlertMaintenanceWindowId): string => nameOfWindow(windows, id)
	const filter = windowIdOfParam(model.search.window)
	const shown = Option.match(filter, {
		onNone: () => silences,
		onSome: (id) => Arr.filter(silences, (silence) => silence.maintenance_window_id === id),
	})
	const byStatus = (status: V2AlertSilence["status"]) =>
		Arr.filter(shown, (silence) => silenceStatusAt(silence, nowMs) === status)
	const ended = Arr.filter(byStatus("ended"), (silence) => endsAtMs(silence) > nowMs - ENDED_VISIBLE_MS)
	const active = byStatus("active")
	const scheduled = byStatus("scheduled")
	const chip = Option.map(filter, (id) =>
		HStack(h, { gap: "2", wrap: true }).children(
			RemovableChip(h, {
				label: `Window: ${windowName(id)}`,
				onRemove: Message.ClickedClearWindowFilter(),
			}),
		),
	)
	if (active.length + scheduled.length + ended.length === 0)
		return Option.match(chip, {
			onNone: () => silencesEmptyState(h),
			onSome: (row) => VStack(h, { gap: "4" }).children(row, windowOccurrencesEmpty(h)),
		})
	const options = { nowMs, timeZone, ruleName, rulesLoaded: model.rules !== null, windowName }
	return VStack(h, { gap: "6" }).children(
		Option.toArray(chip),
		active.length === 0
			? [Typography(h, { size: "xs", tone: "muted" }).children("Nothing is silenced right now")]
			: [],
		section(h, model, "Active", active, options),
		section(h, model, "Scheduled", scheduled, options),
		section(h, model, "Ended or cancelled in the last 7 days", ended, options),
	)
}

export const silencesTab = (h: H, model: Model, nowMs: number, timeZone: string) => {
	const data = model.silences.data
	if (AsyncData.isFailure(data))
		return ErrorState(h, {
			failure: data.error,
			title: "Couldn't load silences",
			onRetry: Message.ClickedRetrySilences(),
			className: "py-12",
		})
	return Option.match(AsyncData.getData(data), {
		onNone: () =>
			VStack(h, { gap: "4" }).children(
				Skeleton(h, { className: "h-6 w-40" }),
				Skeleton(h, { className: "h-40 w-full" }),
			),
		onSome: (silences) => loaded(h, model, silences, nowMs, timeZone),
	})
}
