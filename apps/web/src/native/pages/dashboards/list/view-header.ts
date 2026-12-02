// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's header: its actions, the counts readout, the outage banners and error. */
import type * as Policy from "@maple/domain/policy"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { formatRelativeTimeOrDate, toEpochMs } from "@maple/ui/lib/time-format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FileInput } from "@maple/views/kit/FileInput"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Array as Arr, String as Str } from "effect"
import { GatedControl } from "../../../kit/GatedControl"
import type { ListDashboard } from "./data"
import { IMPORT_INPUT_ID, ListMessage } from "./messages"

type H = Html.H<ListMessage>

// Browsers word a dropped connection differently; any of these means the write never reached Maple.
const UNREACHABLE = /failed to fetch|networkerror|load failed|network request failed/i

/** A failed write's cause: "Couldn't reach Maple" for a dropped connection, else the stored reason. */
const writeFailureCause = (error: string): string =>
	UNREACHABLE.test(error) ? "Couldn't reach Maple" : Str.replace(/[.\s]+$/, "")(error)

/** Said on the list's failure card and on the disabled buttons when both are down. */
const LIST_FAILED_READ_ONLY = "Creating and importing are off until Maple reconnects."

export type WriteState = Readonly<{
	persistenceError: string | null
	isDegraded: boolean
	isLoadFailed: boolean
}>

/** Why writes are off, or `null` while they are on. */
export const readOnlyReason = (state: WriteState): string | null =>
	state.persistenceError === null && !state.isDegraded
		? null
		: state.isLoadFailed
			? LIST_FAILED_READ_ONLY
			: state.persistenceError === null
				? "Live sync is unavailable. Editing is off until it reconnects."
				: UNREACHABLE.test(state.persistenceError)
					? "Couldn't reach Maple. Editing is off until it reconnects."
					: `${writeFailureCause(state.persistenceError)}. Editing is off until it recovers.`

/** A disabled write control says why on hover: a disabled button gets no pointer events itself. */
const WithReason = (h: H, reason: string | null, child: View.Content<ListMessage>) =>
	reason === null
		? child
		: HStack(h, { align: "stretch", inline: true, as: "span", className: "cursor-not-allowed" })
				.attrs({ title: reason })
				.children(child)

/** A write control: locked for a role without `dashboards:edit`, else off with `reason` while writes are. */
const WriteControl = (
	h: H,
	grants: ReadonlyArray<Policy.Permission>,
	reason: string | null,
	control: (isDisabled: boolean) => View.Content<ListMessage>,
) =>
	GatedControl(h, { grants }, "dashboards:edit", (isLocked) =>
		isLocked ? control(true) : WithReason(h, reason, control(reason !== null)),
	)

const inlineStart = (h: H, name: "GridIcon" | "UploadIcon" | "PlusIcon") =>
	Icon(h, name).attr("data-icon", "inline-start")

/** Browse templates, Import (the hidden file input) and, once rows exist, Create dashboard. */
export const Actions = (
	h: H,
	grants: ReadonlyArray<Policy.Permission>,
	reason: string | null,
	hasRows: boolean,
) =>
	HStack(h, { gap: "1", align: "center", wrap: true }).children(
		Button(h, { variant: "outline", size: "sm" }, [inlineStart(h, "GridIcon"), "Browse templates"]).on(
			"click",
			ListMessage.ClickedBrowseTemplates(),
		),
		WriteControl(h, grants, reason, (isDisabled) =>
			Button(h, { variant: "outline", size: "sm", isDisabled }, [
				inlineStart(h, "UploadIcon"),
				"Import",
			]).on("click", ListMessage.ClickedImport()),
		),
		hasRows &&
			WriteControl(h, grants, reason, (isDisabled) =>
				Button(h, { size: "sm", isDisabled }, [inlineStart(h, "PlusIcon"), "Create dashboard"]).on(
					"click",
					ListMessage.ClickedCreate(),
				),
			),
		FileInput(h, {
			id: IMPORT_INPUT_ID,
			label: "Import dashboard JSON file",
			accept: ".json",
			onChange: (files) => ListMessage.ChoseImportFile({ files }),
		}),
	)

/**
 * Pinned with the header: it explains the disabled buttons above it. When the list failed too, its
 * error state already explains the outage, so the banner is dropped.
 */
export const PersistenceBanner = (h: H, error: string | null, isListFailed: boolean) => {
	if (error === null || isListFailed) return undefined
	const cause = UNREACHABLE.test(error)
		? "Couldn't reach Maple, so editing, import and delete are off until it reconnects."
		: `${writeFailureCause(error)}. Editing, import and delete are off until it recovers.`
	return Alert(h, { variant: "crit", size: "sm", className: "mb-3" }).children(
		Icon(h, "CircleWarningIcon", { size: 14 }),
		AlertDescription(h, TONE_TEXT.crit).children(`${cause} Your dashboards are safe and still readable.`),
	)
}

/** What is shown is a frozen HTTP snapshot and writes are off. */
export const SnapshotBanner = (h: H) =>
	HStack(h, {
		gap: "2",
		align: "start",
		className:
			"mb-3 rounded-md border border-border bg-surface-sunken p-2.5 text-xs text-muted-foreground",
	}).children(
		Icon(h, "CircleWarningIcon", { size: 14, className: "mt-0.5 shrink-0" }),
		h.span
			.class("flex-1")
			.children(
				"Live sync is unavailable, so this is a snapshot loaded over HTTP. It won't update on its own and editing is disabled.",
			),
		Button(h, { size: "xs", variant: "ghost", className: "-my-1 shrink-0" }, ["Sync again"]).on(
			"click",
			ListMessage.ClickedRetrySync(),
		),
	)

/** The sync stream and the HTTP fallback both failed. */
const LIST_LOAD_FAILURE: LoadFailure = {
	_tag: "@maple/web/dashboards/ListLoadFailed",
	type: "api_error",
	code: "dashboards_list_unavailable",
	title: "Couldn't load dashboards",
	message: "Your dashboards are safe. Try again to reload the list.",
	retryable: false,
	recovery: "retry",
}

export const ListLoadError = (h: H, isReadOnly: boolean) =>
	ErrorState(h, {
		failure: LIST_LOAD_FAILURE,
		onRetry: ListMessage.ClickedRetrySync(),
		note: isReadOnly ? LIST_FAILED_READ_ONLY : undefined,
		className: "min-h-64",
	})

/** Counts, then the newest edit as a timestamp (`formatRelativeTimeOrDate` text). */
export const HeaderSummary = (
	h: H,
	dashboards: ReadonlyArray<ListDashboard>,
	options: Readonly<{ nowMs: number; timeZone: string; locale: string }>,
): ReadonlyArray<View.Content<ListMessage>> => {
	if (dashboards.length === 0) return ["No dashboards yet"]
	const widgets = Arr.reduce(dashboards, 0, (total, dashboard) => total + dashboard.widgetCount)
	const latest = Arr.reduce<ListDashboard, string | null>(dashboards, null, (newest, dashboard) =>
		newest === null || toEpochMs(dashboard.updatedAt) > toEpochMs(newest) ? dashboard.updatedAt : newest,
	)
	const empty = Arr.filter(dashboards, (dashboard) => dashboard.widgetCount === 0).length
	const parts: ReadonlyArray<View.Content<ListMessage>> = [
		countLabel(dashboards.length, "dashboard", undefined, options.locale),
		countLabel(widgets, "widget", undefined, options.locale),
		...(latest === null
			? []
			: [
					Timestamp(h, {
						value: latest,
						timeZone: options.timeZone,
						nowMs: options.nowMs,
						prefix: "last edited",
						label: formatRelativeTimeOrDate(
							latest,
							options.nowMs,
							options.timeZone,
							options.locale,
						),
					}),
				]),
		...(empty > 0 ? [`${empty} with no widgets`] : []),
	]
	return Arr.flatMap(parts, (part, index) => (index === 0 ? [part] : [" · ", part]))
}
