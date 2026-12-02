// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's sections (Effect UI), as the Foldkit source page's `settingsTab`. */
import type { Html } from "@effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds, FieldState } from "@maple/views/ui/field.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { AppRoute, hrefOf } from "../../../../route"
import { keepsStoredData } from "../../../../page/sources/kit/integration"
import { platformMeta } from "../../../../page/sources/kit/platforms"
import { hasToken } from "../../../../page/sources/kit/shared"
import { DangerRow, DangerZone } from "../../../kit/DangerZone"
import { SettingsSection } from "../../../kit/SettingsSection"
import { SourceStatusBadge } from "../../../kit/SourceParts"
import { RulesEditor } from "../RulesEditor"
import { PausedLabel } from "./parts"
import { SettingsTabMessage as Msg } from "./settings-messages"
import type { SettingsTabModel, SettingsTabProps } from "./settings-model"

type H = Html.H<Msg>

const NAME_IDS: FieldIds = {
	control: "source-settings-name",
	label: "source-settings-name-label",
	error: "source-settings-name-error",
}
const DESCRIPTION_IDS: FieldIds = {
	control: "source-settings-description",
	label: "source-settings-description-label",
	error: "source-settings-description-error",
}

const stateOf = (value: string, initial: string): FieldState => ({
	isInvalid: false,
	isDirty: value !== initial,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

export const GeneralSection = (h: H, model: SettingsTabModel, source: V2Source) => {
	const nameState = stateOf(model.name, source.name)
	const descriptionState = stateOf(model.description, source.description ?? "")
	return SettingsSection(h, { id: "source-settings-general", title: "General" }, [
		VStack(h, { gap: "4" }).children(
			Field(h, { state: nameState }).children(
				FieldLabel(h, { ids: NAME_IDS, state: nameState }).children("Name"),
				FieldInput(h, { ids: NAME_IDS, state: nameState })
					.value(model.name)
					.attr("maxlength", "100")
					.on("input", ({ value }) => Msg.ChangedName({ value })),
			),
			Field(h, { state: descriptionState }).children(
				FieldLabel(h, { ids: DESCRIPTION_IDS, state: descriptionState }).children(
					"Description",
					" ",
					Typography(h, { tone: "muted", weight: "normal" }).children("(optional)"),
				),
				Textarea(h, { id: DESCRIPTION_IDS.control })
					.value(model.description)
					.attr("maxlength", "500")
					.on("input", ({ value }) => Msg.ChangedDescription({ value })),
			),
		),
	])
}

const NEW_SOURCE_HREF = hrefOf(AppRoute.SourcesNew({ search: {} }))

/** The default source has no rules of its own: a new source is where limits go. */
export const DefaultRulesSection = (h: H) =>
	SettingsSection(
		h,
		{
			id: "source-settings-rules",
			title: "Rules",
			framed: false,
			description: [
				"The default source stands for your organization's ingest keys and has no rules. ",
				h.a.attrs({ href: NEW_SOURCE_HREF, class: LINK_CLASS }).children("Create a source"),
				" to limit signals, cap the rate or stamp attributes.",
			],
		},
		[],
	)

const LINK_CLASS = typographyClass({ tone: "foreground", className: "underline underline-offset-2" })

/** A token source's rules, applied by the gateway. */
export const RulesSection = (h: H, model: SettingsTabModel, props: SettingsTabProps) =>
	SettingsSection(
		h,
		{
			id: "source-settings-rules",
			title: "Rules",
			description: ["Applied by the ingest gateway to everything this source sends."],
		},
		[
			RulesEditor(h, {
				model: model.rules,
				idPrefix: "source-settings-rules",
				clock: { nowMs: model.clockMs ?? props.nowMs, timeZone: props.timeZone },
				onToggleSignal: (signal) => Msg.ToggledSignal({ signal }),
				onRateLimit: (value) => Msg.ChangedRateLimit({ value }),
				onAttribute: (rowId, field, value) => Msg.ChangedAttribute({ rowId, field, value }),
				onMode: (rowId, value) => Msg.PickedMode({ rowId, value }),
				onRemoveAttribute: (rowId) => Msg.ClickedRemoveAttribute({ rowId }),
				onAddAttribute: Msg.ClickedAddAttribute(),
				onExpiry: (value) => Msg.PickedExpiry({ value }),
				onArrow: (label, index) => Msg.ArrowedToggle({ label, index }),
			}),
		],
	)

/** An integration source: no token, rate limit or signal filter to set, so pausing is its control. */
export const IngestionSection = (h: H, props: SettingsTabProps) => {
	const source = props.source
	const isPaused = source.status === "paused"
	return SettingsSection(
		h,
		{
			id: "source-settings-ingestion",
			title: "Ingestion",
			description: [
				"Maple collects this data through the integration, so there is no token, rate limit or signal filter to set. Pause it to stop storing and billing without disconnecting.",
			],
		},
		[
			HStack(h, { gap: "4", justify: "between" }).children(
				VStack(h, { gap: "1", shrink: true }).children(
					SourceStatusBadge(h, source, { nowMs: props.nowMs, showTime: false }),
					Typography(h, { size: "xs", tone: "muted" }).children(
						...(isPaused
							? PausedLabel(h, source, props.timeZone)
							: ["Collected and stored as it arrives"]),
					),
				),
				isPaused
					? Button(h, { variant: "outline", size: "sm", isLoading: props.busy === "resume" }, [
							"Resume",
						]).on("click", Msg.ClickedResume())
					: Button(h, { variant: "outline", size: "sm", isLoading: props.busy === "pause" }, [
							"Pause",
						]).on("click", Msg.ClickedPause()),
			),
		],
	)
}

export const DeleteSection = (h: H, source: V2Source) =>
	DangerZone(h, { id: "source-settings-delete" }, [
		DangerRow(h, {
			title: "Delete source",
			description: hasToken(source)
				? ["Removes this source and its token. Senders using it are rejected within a minute."]
				: [
						`Disconnects ${platformMeta(source.platform).label} and removes this source. `,
						keepsStoredData(source)
							? "Nothing new is collected or billed. Data already stored stays until retention ends."
							: "Nothing new is collected, and its repositories and commits are deleted.",
					],
			action: Button(h, { variant: "destructive-outline", size: "sm" }, ["Delete source"]).on(
				"click",
				Msg.ClickedDelete(),
			),
		}),
	])
