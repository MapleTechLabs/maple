import type { V2Source } from "@maple/domain/http/v2"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../../route"
import { ingestionHref } from "../../../native/pages/settings/ingest-rule/hrefs"
import { button } from "@maple/views/ui/button"
import { type FieldIds, type FieldState, field, fieldLabel, input } from "@maple/views/ui/field"
import { textarea } from "@maple/views/ui/textarea"
import { dangerRow, dangerZone } from "../../kit/danger-zone"
import { saveBar } from "../../kit/save-bar"
import { settingsSection, settingsSections } from "../../kit/settings-section"
import { rulesOutcome } from "../kit/rules"
import * as RulesView from "../kit/rules-view"
import * as Setup from "../kit/setup"
import { keepsStoredData } from "../kit/integration"
import { platformMeta } from "../kit/platforms"
import { hasToken, pausedLabel } from "../kit/shared"
import { sourceStatusBadge } from "../kit/status"
import { Message } from "./message"
import { isTabDirty } from "./update"
import { retentionSection } from "./view-retention"
import type { Model, RevealedToken, SettingsForm } from "./model"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { String as Str } from "effect"

type H = HtmlBuilder<Message>

const LINK_CLASS = typographyClass({ tone: "foreground", className: "underline underline-offset-2" })
const INGESTION_HREF = ingestionHref()

const note = (h: H, children: ReadonlyArray<Html | string>) =>
	typography(h, { size: "sm", tone: "muted", as: "p" }, children)

export const setupTab = (h: H, model: Model, source: V2Source, revealed: RevealedToken | null): Html => {
	if (source.is_default)
		return note(h, [
			"The default source receives everything sent with your organization's ingest keys. Setup steps are on the ",
			h.a([h.Href(INGESTION_HREF), h.Class(LINK_CLASS)], ["Ingestion"]),
			" page.",
		])
	return h.div(
		[h.Class("max-w-3xl")],
		model.setup === null
			? []
			: [
					Setup.view(h, {
						model: model.setup,
						toParentMessage: (message) => Message.GotSetupMessage({ message }),
						platform: source.platform,
						name: source.name,
						token: revealed?.secret ?? null,
						keyPrefix: source.key_prefix,
						idPrefix: "source-setup",
					}),
				],
	)
}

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

const generalSection = (h: H, form: SettingsForm, source: V2Source): Html => {
	const nameState = stateOf(form.name, source.name)
	const descriptionState = stateOf(form.description, source.description ?? "")
	return settingsSection(h, { id: "source-settings-general", title: "General" }, [
		vstack(h, { gap: "4" }, [
			field(h, { state: nameState }, [
				fieldLabel(h, { ids: NAME_IDS, state: nameState }, "Name"),
				input(h, {
					ids: NAME_IDS,
					state: nameState,
					attributes: [
						h.Value(form.name),
						h.Attribute("maxlength", "100"),
						h.OnInput((value) => Message.ChangedSettingsName({ value })),
					],
				}),
			]),
			field(h, { state: descriptionState }, [
				fieldLabel(h, { ids: DESCRIPTION_IDS, state: descriptionState }, [
					"Description",
					" ",
					typography(h, { tone: "muted", weight: "normal" }, ["(optional)"]),
				]),
				textarea(h, {
					id: DESCRIPTION_IDS.control,
					attributes: [
						h.Value(form.description),
						h.Attribute("maxlength", "500"),
						h.OnInput((value) => Message.ChangedSettingsDescription({ value })),
					],
				}),
			]),
		]),
	])
}

const NEW_SOURCE_HREF = hrefOf(AppRoute.SourcesNew({ search: {} }))

/** The default source has no rules of its own: a new source is where limits go. */
const defaultRulesSection = (h: H): Html =>
	settingsSection(
		h,
		{
			id: "source-settings-rules",
			title: "Rules",
			framed: false,
			description: [
				"The default source stands for your organization's ingest keys and has no rules. ",
				h.a([h.Href(NEW_SOURCE_HREF), h.Class(LINK_CLASS)], ["Create a source"]),
				" to limit signals, cap the rate or stamp attributes.",
			],
		},
		[],
	)

/** An integration source: no token, rate limit or signal filter to set, so pausing is its control. */
const ingestionSection = (h: H, model: Model, source: V2Source, timeZone: string): Html => {
	const isPaused = source.status === "paused"
	return settingsSection(
		h,
		{
			id: "source-settings-ingestion",
			title: "Ingestion",
			description: [
				"Maple collects this data through the integration, so there is no token, rate limit or signal filter to set. Pause it to stop storing and billing without disconnecting.",
			],
		},
		[
			hstack(h, { gap: "4", justify: "between" }, [
				vstack(h, { gap: "1", shrink: true }, [
					sourceStatusBadge(h, source, { nowMs: model.nowMs ?? 0, showTime: false }),
					typography(h, { size: "xs", tone: "muted" }, [
						...(isPaused
							? pausedLabel(h, source, timeZone)
							: ["Collected and stored as it arrives"]),
					]),
				]),
				isPaused
					? button(
							h,
							{
								variant: "outline",
								size: "sm",
								isLoading: model.busy === "resume",
								attributes: [h.OnClick(Message.ClickedResume())],
							},
							["Resume"],
						)
					: button(
							h,
							{
								variant: "outline",
								size: "sm",
								isLoading: model.busy === "pause",
								attributes: [h.OnClick(Message.ClickedPauseUntilResumed())],
							},
							["Pause"],
						),
			]),
		],
	)
}

const deleteSection = (h: H, source: V2Source): Html =>
	dangerZone(h, { id: "source-settings-delete" }, [
		dangerRow(h, {
			title: "Delete source",
			description: hasToken(source)
				? ["Removes this source and its token. Senders using it are rejected within a minute."]
				: [
						`Disconnects ${platformMeta(source.platform).label} and removes this source. `,
						keepsStoredData(source)
							? "Nothing new is collected or billed. Data already stored stays until retention ends."
							: "Nothing new is collected, and its repositories and commits are deleted.",
					],
			action: button(
				h,
				{
					variant: "destructive-outline",
					size: "sm",
					attributes: [h.OnClick(Message.ClickedDelete())],
				},
				["Delete source"],
			),
		}),
	])

/** General for every source; rules for token sources, pausing for integrations, deleting for both. */
export const settingsTab = (h: H, model: Model, source: V2Source, timeZone: string): Html => {
	const form = model.settings
	if (form === null) return h.empty
	const isToken = hasToken(source)
	const isValid = Str.trim(form.name).length > 0 && (!isToken || rulesOutcome(form.rules).valid)
	const save = saveBar(h, {
		isDirty: isTabDirty(model),
		isPending: form.isSaving || model.retention?.isSaving === true,
		isSaveDisabled: !isValid,
		onDiscard: Message.ClickedDiscardSettings(),
		onSave: Message.SubmittedSettings(),
	})
	const retention = retentionSection(h, model, source, { nowMs: model.nowMs, timeZone })
	// Token sources save the rules too; the rest save General alone. Retention saves beside either.
	const sections: ReadonlyArray<Html> = isToken
		? [
				generalSection(h, form, source),
				settingsSection(
					h,
					{
						id: "source-settings-rules",
						title: "Rules",
						description: ["Applied by the ingest gateway to everything this source sends."],
					},
					[
						RulesView.view(h, {
							model: form.rules,
							toParentMessage: (message) => Message.GotRulesMessage({ message }),
							idPrefix: "source-settings-rules",
							clock: model.nowMs === null ? null : { nowMs: model.nowMs, timeZone },
						}),
					],
				),
				retention,
				deleteSection(h, source),
				...save,
			]
		: [
				generalSection(h, form, source),
				...(source.is_default
					? [defaultRulesSection(h), retention]
					: [ingestionSection(h, model, source, timeZone), retention, deleteSection(h, source)]),
				...save,
			]
	return h.form(
		[h.Class("max-w-4xl"), h.OnSubmit(Message.SubmittedSettings())],
		[settingsSections(h, sections)],
	)
}
