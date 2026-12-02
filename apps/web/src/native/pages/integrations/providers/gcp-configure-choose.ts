// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The wizard's frame and its data step, as `view-gcp-configure-parts`, `-collect` and `-choose`:
 * the header with the step trail, what to collect with what saving each change does, and the
 * confirmation before a change that acts in Maple at once.
 */
import {
	FACTS,
	INFO_MARK,
	TITLE_MARK,
	WARN_MARK,
} from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, String as Str } from "effect"
import {
	GCP_SCOPE_NAMES,
	gcpCollectLock,
	type GcpDraftEffect,
	logRouterUrl,
} from "../../../../page/infra-integrations/gcp/connector-state"
import type {
	Capability,
	GcpFlags,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { CONFIGURE_DIALOG_ID } from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import {
	CAPABILITIES,
	CAPABILITY_IDS,
	LOCK_NOTES,
	STEPS,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { chooseChanges } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import { FeatureList } from "../../../kit/FeatureList"
import { LogFilter } from "./gcp-configure-filter"
import { FooterNote, GCP_TITLE, SMALL } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>
type Children = ReadonlyArray<View.Content<Msg> | string>

export type StepIndex = 0 | 1 | 2 | 3

/** `step` is null once every step is done: the finished flow shows no trail. */
export const ConfigureHeader = (h: H, title: Children, step: StepIndex | null) =>
	DialogHeader(h, "dialog", "gap-5").children(
		DialogTitle(h, "dialog", CONFIGURE_DIALOG_ID, "flex items-center gap-3 pr-8").children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: TITLE_MARK,
			}).children(Icon(h, "GoogleCloudIcon", { size: 18 })),
			h.span.class("min-w-0").children(...title),
		),
		step !== null &&
			AnswerTrail(h, {
				label: "Setup progress",
				steps: Arr.map(STEPS, (label, index) => ({
					label,
					state: index < step ? "done" : index === step ? "current" : "next",
				})),
			}),
	)

export const ConfigurePanel = (h: H, className?: string) =>
	DialogPanel(h, "dialog", CONFIGURE_DIALOG_ID, { className })

// The popup reads in the display face; the footer's buttons keep the standard button face.
export const ConfigureFooter = (h: H) => DialogFooter(h, "dialog", "font-sans")

const NoteLine = (h: H, tone: "warn" | "info", text: string) =>
	HStack(h, { gap: "1.5", align: "start" }).children(
		tone === "warn"
			? Icon(h, "AlertWarningIcon", { size: 12, className: WARN_MARK })
			: Icon(h, "CircleInfoIcon", { size: 12, className: INFO_MARK }),
		Typography(h, { size: "xs", as: "p", className: "text-pretty" }).children(text),
	)

/** What to collect, each switch with what saving it does and when (`effect`, for a connection). */
export const CollectFields = (
	h: H,
	options: Readonly<{
		flags: GcpFlags
		metricsAvailable: boolean
		effect?: (capability: Capability) => GcpDraftEffect | null
		logFilter: View.Content<Msg>
	}>,
) => {
	const { flags, metricsAvailable } = options
	const locks = Arr.map(CAPABILITY_IDS, (capability) => gcpCollectLock(flags, capability, metricsAvailable))
	return h.fieldset.class(vstackClass({ gap: "3" })).children(
		h.legend.class(cn(GCP_TITLE, "mb-3")).children("What should Maple collect?"),
		FeatureList(h, {
			idPrefix: "gcp-collect",
			rows: Arr.map(CAPABILITY_IDS, (capability, index) => {
				const { spec, flag, effects } = CAPABILITIES[capability]
				const note = options.effect?.(capability) ?? null
				const lock = locks[index] ?? null
				return {
					spec,
					isChecked: flags[flag],
					isDisabled: lock !== null,
					onToggle: Msg.ToggledCollect({ capability }),
					children: [
						...(lock === "metrics-unavailable"
							? [NoteLine(h, "info", LOCK_NOTES["metrics-unavailable"])]
							: []),
						...(note === null
							? []
							: [NoteLine(h, note === "stops-now" ? "warn" : "info", effects[note])]),
						...(capability === "logs" && flags.logs_enabled ? [options.logFilter] : []),
					],
				}
			}),
		}),
		// A rule of the set, so it stands under all and not under the one it happens to lock.
		locks.includes("last-on") && h.p.class(SMALL).children(LOCK_NOTES["last-on"]),
	)
}

export const ChooseStage = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	options: Readonly<{ title: Children; metricsAvailable: boolean; cancel: View.Content<Msg> }>,
) => {
	const { changed, scripted } = chooseChanges(connector, configure.chooseFlags)
	return [
		ConfigureHeader(h, options.title, 1),
		ConfigurePanel(h).children(
			CollectFields(h, {
				flags: configure.chooseFlags,
				metricsAvailable: options.metricsAvailable,
				effect: (capability) => chooseChanges(connector, configure.chooseFlags).effect(capability),
				logFilter: LogFilter(
					h,
					configure,
					connector.applied_logs_enabled === true,
					logRouterUrl(connector),
				),
			}),
		),
		ConfigureFooter(h).children(
			changed.length > 0 &&
				!scripted &&
				FooterNote(h, ["Nothing to run after this: Google Cloud still has what it needs."]),
			options.cancel,
			Button(h, { isLoading: configure.isSaving && !configure.isConfirmOpen }, [
				changed.length === 0 ? "Continue" : scripted ? "Save and continue" : "Save",
			]).on("click", Msg.ClickedChooseApply()),
		),
	]
}

type Changes = ReturnType<typeof chooseChanges>

const named = (list: Changes["immediate"]): string =>
	Arr.join(
		Arr.map(list, ({ capability }) => Str.toLowerCase(CAPABILITIES[capability].title)),
		" and ",
	)

/** One save can turn one capability off and the other back on: the question names both. */
export const ChooseConfirm = (h: H, configure: GcpConfigure, connector: V2GcpConnector) => {
	const { immediate, stopping, resuming } = chooseChanges(connector, configure.chooseFlags)
	const turned = Arr.join(
		Arr.filter(
			[
				stopping.length > 0 ? `${named(stopping)} off` : null,
				resuming.length > 0 ? `${named(resuming)} back on` : null,
			],
			(part) => part !== null,
		),
		" and ",
	)
	const list = (term: string, lines: ReadonlyArray<string>) =>
		h.div.children(
			h.dt.class("font-medium").children(term),
			...Arr.map(lines, (line) =>
				h.dd.class(typographyClass({ tone: "muted", className: "text-pretty" })).children(line),
			),
		)
	return ConfirmDialog(h, {
		id: "gcp-configure-confirm",
		open: configure.isConfirmOpen,
		onClose: Msg.ClosedConfirm(),
		isNested: true,
		tone: stopping.length > 0 ? "destructive" : "default",
		hasIcon: stopping.length > 0,
		title: [
			`Turn ${turned}`,
			" for ",
			GCP_SCOPE_NAMES[connector.scope_type],
			" ",
			h.span.class("whitespace-nowrap").children(connector.scope_id),
			"?",
		],
		// Turning off leaves something for the script to remove; turning back on leaves nothing to run.
		confirmLabel:
			stopping.length === 0
				? "Turn on"
				: resuming.length === 0
					? "Turn off and continue"
					: "Save and continue",
		onConfirm: Msg.ConfirmedSave(),
		isPending: configure.isSaving,
		children: [
			h.dl.class(FACTS).children(
				list(
					"In Maple",
					Arr.map(immediate, ({ capability, acts }) => CAPABILITIES[capability].now[acts]),
				),
				list(
					"In Google Cloud",
					Arr.map(immediate, ({ capability, acts }) => CAPABILITIES[capability].later[acts]),
				),
			),
		],
	})
}
