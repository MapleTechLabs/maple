import { TONE_TEXT } from "@maple/ui/lib/tone"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription } from "@maple/views/ui/alert"
import { button } from "@maple/views/ui/button"
import { errorState } from "@maple/views/ui/error-state"
import { fileInput } from "@maple/views/ui/file-input"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { icon } from "@maple/views/ui/icon"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { headerSummary } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { isDegraded, isLoadFailed, listedOf } from "./update"
import { listBody, listSkeleton } from "./view-list"
import { snapshotBanner } from "../kit/live-sync"
import { String as Str } from "effect"
import { hstack } from "@maple/views/ui/stack"
import { gatedControl } from "../../kit/session-grants"

type H = HtmlBuilder<Message>

/** A disabled write control says why on hover: a disabled button gets no pointer events itself. */
const withReason = (h: H, reason: string | null, child: Html): Html =>
	reason === null
		? child
		: hstack(
				h,
				{
					align: "stretch",
					inline: true,
					as: "span",
					className: "cursor-not-allowed",
					attributes: [h.Title(reason)],
				},
				[child],
			)

// Browsers word a dropped connection differently; any of these means the write never reached Maple.
const UNREACHABLE = /failed to fetch|networkerror|load failed|network request failed/i

/** A failed write's cause: "Couldn't reach Maple" for a dropped connection, else the stored reason. */
const writeFailureCause = (error: string): string =>
	UNREACHABLE.test(error) ? "Couldn't reach Maple" : Str.replace(/[.\s]+$/, "")(error)

/** Said on the list's failure card and on the disabled buttons when both are down. */
const LIST_FAILED_READ_ONLY = "Creating and importing are off until Maple reconnects."

/** Why writes are off, or `null` while they are on. */
const readOnlyReason = (model: Model): string | null =>
	model.persistenceError === null && !isDegraded(model)
		? null
		: isLoadFailed(model)
			? LIST_FAILED_READ_ONLY
			: model.persistenceError === null
				? "Live sync is unavailable. Editing is off until it reconnects."
				: UNREACHABLE.test(model.persistenceError)
					? "Couldn't reach Maple. Editing is off until it reconnects."
					: `${writeFailureCause(model.persistenceError)}. Editing is off until it recovers.`

/** A write control: locked for a role without `dashboards:edit`, else off with `reason` while writes are. */
const writeControl = (h: H, model: Model, reason: string | null, control: (isDisabled: boolean) => Html) =>
	gatedControl(h, model, "dashboards:edit", (isLocked) =>
		isLocked ? control(true) : withReason(h, reason, control(reason !== null)),
	)

/** Browse templates, Import (the hidden file input) and, once rows exist, Create dashboard. */
const actions = (h: H, model: Model, reason: string | null, hasRows: boolean): Html =>
	hstack(h, { gap: "1", align: "center", wrap: true }, [
		button(
			h,
			{ variant: "outline", size: "sm", attributes: [h.OnClick(Message.ClickedBrowseTemplates())] },
			[
				icon(h, "GridIcon", { attributes: [h.DataAttribute("icon", "inline-start")] }),
				"Browse templates",
			],
		),
		writeControl(h, model, reason, (isDisabled) =>
			button(
				h,
				{
					variant: "outline",
					size: "sm",
					isDisabled,
					attributes: [h.OnClick(Message.ClickedImport())],
				},
				[icon(h, "UploadIcon", { attributes: [h.DataAttribute("icon", "inline-start")] }), "Import"],
			),
		),
		...(hasRows
			? [
					writeControl(h, model, reason, (isDisabled) =>
						button(
							h,
							{
								size: "sm",
								isDisabled,
								attributes: [h.OnClick(Message.ClickedCreate())],
							},
							[
								icon(h, "PlusIcon", {
									attributes: [h.DataAttribute("icon", "inline-start")],
								}),
								"Create dashboard",
							],
						),
					),
				]
			: []),
		fileInput(h, {
			id: "dashboards-import-input",
			label: "Import dashboard JSON file",
			accept: ".json",
			onChange: (files) => Message.ChoseImportFile({ files }),
		}),
	])

/**
 * Pinned with the header: it explains the disabled buttons above it. When the list failed too, its
 * error state already explains the outage, so the banner is dropped.
 */
const persistenceBanner = (h: H, error: string | null, isListFailed: boolean): Html | undefined => {
	if (error === null || isListFailed) return undefined
	const cause = UNREACHABLE.test(error)
		? "Couldn't reach Maple, so editing, import and delete are off until it reconnects."
		: `${writeFailureCause(error)}. Editing, import and delete are off until it recovers.`
	return alert(h, { variant: "crit", size: "sm", className: "mb-3" }, [
		icon(h, "CircleWarningIcon", { size: 14 }),
		alertDescription(h, [`${cause} Your dashboards are safe and still readable.`], TONE_TEXT.crit),
	])
}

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

const listLoadError = (h: H, isReadOnly: boolean): Html =>
	errorState(h, {
		failure: LIST_LOAD_FAILURE,
		onRetry: Message.ClickedRetrySync(),
		note: isReadOnly ? LIST_FAILED_READ_ONLY : undefined,
		className: "min-h-64",
	})

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const listed = listedOf(model)
	const isReady = listed !== null && model.nowMs !== null && model.isPrefsLoaded
	// The counts join the page line once the list is in.
	const description = h.span(
		[],
		[
			"Charts and tables over your telemetry, saved as boards.",
			...(isReady && listed !== null && model.nowMs !== null
				? [
						" ",
						h.span(
							[],
							headerSummary(h, listed, model.nowMs, inputs.context.timeZone, model.locale),
						),
					]
				: []),
		],
	)
	const reason = readOnlyReason(model)
	return dashboardPage(
		h,
		{
			title: "Dashboards",
			description,
			actions: actions(h, model, reason, listed !== null && listed.length > 0),
			sticky: persistenceBanner(h, model.persistenceError, isLoadFailed(model)),
		},
		isLoadFailed(model)
			? [listLoadError(h, reason !== null)]
			: [
					...(isDegraded(model) ? [snapshotBanner(h, "this", Message.ClickedRetrySync())] : []),
					isReady && listed !== null && model.nowMs !== null
						? listBody(h, model, listed, model.nowMs, inputs.context.timeZone)
						: listSkeleton(h),
				],
	)
})
