// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A push source on one page (Effect UI), as `page/sources/new/view-push`: name it, Create, and the
 * token lands in the snippet under the name.
 */
import type { Html } from "@effect/ui/html"
import { isPublicSourcePlatform, isPushSourcePlatform, type SourcePlatform } from "@maple/primitives"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Field, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds, FieldState } from "@maple/views/ui/field.helpers"
import { String as Str } from "effect"
import { defaultSourceName } from "../../../../page/sources/kit/platforms"
import { rulesOutcome } from "../../../../page/sources/kit/rules"
import { sourceHref } from "../../../../page/sources/kit/shared"
import { FlowColumns, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import { RulesEditor } from "../RulesEditor"
import { SetupPanel } from "../SetupPanel"
import { FlowFooter } from "./FlowFooter"
import { type ConnectModel, ConnectMessage as Msg, type Created } from "./messages"
import { ShowsUpRail } from "./PushRail"

type H = Html.H<Msg>
export type FlowHost = "page" | "drawer"

const NAME_IDS: FieldIds = { control: "source-name", label: "source-name-label", error: "source-name-error" }
const ADVANCED_PANEL_ID = "source-advanced-panel"

const Note = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

/** Editable until Create answers; the created source's name after it (renamed in its settings). */
const NameField = (h: H, model: ConnectModel, platform: SourcePlatform, created: Created | null) => {
	const value = created === null ? model.name : created.source.name
	const state: FieldState = {
		isInvalid: false,
		isDirty: value !== defaultSourceName(platform),
		isFilled: value !== "",
		isFocused: false,
		isTouched: false,
	}
	return Field(h, { state }).children(
		FieldLabel(h, { ids: NAME_IDS, state }).children("Name"),
		FieldInput(h, { ids: NAME_IDS, state, isDisabled: created !== null })
			.attrs({ maxlength: "100" })
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedName({ value: next })),
	)
}

const Advanced = (h: H, model: ConnectModel) =>
	CollapsibleView(
		h,
		{
			isOpen: model.isAdvancedOpen,
			onToggle: Msg.ToggledAdvanced(),
			panelId: ADVANCED_PANEL_ID,
			triggerClassName:
				"text-muted-foreground hover:text-foreground active:text-foreground group flex items-center gap-1.5 text-sm",
			trigger: [
				Icon(h, "ChevronRightIcon", {
					size: 14,
					className: "transition-transform group-data-[panel-open]:rotate-90",
				}),
				"Advanced",
			],
		},
		[
			h.div.class("mt-4 border-t border-border pt-4").children(
				RulesEditor(h, {
					model: model.rules,
					idPrefix: "source",
					clock: null,
					onToggleSignal: (signal) => Msg.ToggledSignal({ signal }),
					onRateLimit: (value) => Msg.ChangedRateLimit({ value }),
					onAttribute: (rowId, field, value) => Msg.ChangedAttribute({ rowId, field, value }),
					onMode: (rowId, value) => Msg.PickedMode({ rowId, value }),
					onRemoveAttribute: (rowId) => Msg.ClickedRemoveAttribute({ rowId }),
					onAddAttribute: Msg.ClickedAddAttribute(),
					onExpiry: (value) => Msg.PickedExpiry({ value }),
					onArrow: (label, index) => Msg.ArrowedToggle({ label, index }),
				}),
			),
		],
	)

const NameCard = (h: H, model: ConnectModel, platform: SourcePlatform, created: Created | null) =>
	StepCard(
		h,
		{
			icon: "KeyIcon",
			title: created === null ? "Name the source" : "Source",
			note: isPublicSourcePlatform(platform) ? "Public token" : "Write-only token",
		},
		[
			Note(
				h,
				isPublicSourcePlatform(platform)
					? "Your site sends data to Maple with this source's public token. It ships in your client code, which is safe: it can only write to this source, never read."
					: "Your app sends data to Maple with this source's token. It can only write to this source, never read.",
			),
			NameField(h, model, platform, created),
			created === null ? Advanced(h, model) : null,
		],
	)

/** The one-time token, above the snippet it is already written into. */
const TokenField = (h: H, platform: SourcePlatform, created: Created) =>
	VStack(h, { gap: "2" }).children(
		CopyableField(h, {
			id: "source-token",
			label: isPublicSourcePlatform(platform) ? "Public token" : "Token",
			value: created.secret,
			copyLabel: "Source token",
		}),
		Note(h, "Copy it now, it won't be shown again."),
	)

const SendCard = (h: H, model: ConnectModel, platform: SourcePlatform, created: Created | null) => {
	const typed = Str.trim(model.name)
	const name = created === null ? (typed === "" ? defaultSourceName(platform) : typed) : created.source.name
	return StepCard(h, { icon: "CodeIcon", title: `Send data from ${name}` }, [
		created === null ? null : TokenField(h, platform, created),
		SetupPanel(h, {
			key: `source-setup-${platform}`,
			props: {
				platform,
				name,
				token: created === null ? null : created.secret,
				keyPrefix: created === null ? null : created.source.key_prefix,
				idPrefix: "source-setup",
				isCompact: true,
			},
		}),
		created === null ? Note(h, "Create the source to put its token in the snippet.") : null,
	])
}

/** One poll answers it: `last_used_at` is set by the first accepted request. */
const FirstData = (h: H, receiving: boolean) =>
	StatusRow(
		h,
		receiving
			? { tone: "ok", text: "Receiving data." }
			: { tone: "working", text: "Waiting for first data. Checked every 5 seconds." },
	)

const CreateFooter = (h: H, model: ConnectModel) =>
	FlowFooter(h, {
		back: Msg.ClickedBack(),
		hint: "The token is shown once, right after you create the source.",
		actions: [
			Button(
				h,
				{
					type: "submit",
					isDisabled: Str.trim(model.name).length === 0 || !rulesOutcome(model.rules).valid,
					isLoading: model.isSaving,
				},
				["Create source"],
			),
		],
	})

/** The drawer stays in onboarding: Done closes it where the page opens the source. */
const CreatedFooter = (h: H, created: Created, receiving: boolean, host: FlowHost) =>
	FlowFooter(h, {
		back: null,
		hint: receiving
			? "Data is arriving. The source page shows what came in."
			: "Saved. The source keeps listening after you leave.",
		actions: [
			host === "drawer"
				? Button(h, { variant: receiving ? "default" : "outline" }, ["Done"]).on(
						"click",
						Msg.ClickedDone(),
					)
				: LinkButton(
						h,
						{ variant: receiving ? "default" : "outline", href: sourceHref(created.source) },
						["Open source", Icon(h, "ArrowRightIcon", { size: 14 })],
					),
		],
	})

/** `platform` is the picked one before Create and the created source's after it. */
export const PushStep = (
	h: H,
	inputs: Readonly<{
		model: ConnectModel
		platform: SourcePlatform
		created: Created | null
		receiving: boolean
		host: FlowHost
	}>,
) => {
	const { model, platform, created, receiving, host } = inputs
	const columns = FlowColumns(
		h,
		[
			NameCard(h, model, platform, created),
			SendCard(h, model, platform, created),
			created === null ? null : FirstData(h, receiving),
		],
		isPushSourcePlatform(platform) ? ShowsUpRail(h, platform) : null,
	)
	// A form only while there is something to submit: Enter in the read-only token must not create again.
	return created === null
		? h.form
				.class("flex w-full flex-1 flex-col gap-4")
				.on("submit", Msg.SubmittedForm(), { preventDefault: true })
				.children(columns, CreateFooter(h, model))
		: VStack(h, { gap: "4", grow: true, className: "w-full" }).children(
				columns,
				CreatedFooter(h, created, receiving, host),
			)
}
