import type { V2GcpConnector } from "@maple/domain/http/v2"
import { FACTS } from "./gcp-classes"
import { GCP_SCOPE_NAMES, logRouterUrl } from "../connector-state"
import type { ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { confirmDialog } from "@maple/views/ui/confirm-dialog"
import { CAPABILITIES } from "./gcp-configure-copy"
import { chooseChanges } from "./gcp-configure-derive"
import type { ConfigureModel } from "./gcp-configure-schema"
import type { Message } from "../../../integrations/message"
import { GcpMessage } from "./gcp"
import { toHub } from "./view-gcp-parts"
import { collectFields } from "./view-gcp-configure-collect"
import { logFilter } from "./view-gcp-configure-filter"
import { configureFooter, configureHeader, configurePanel, footerNote } from "./view-gcp-configure-parts"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, String as Str } from "effect"

type H = HtmlBuilder<Message>
type Changes = ReturnType<typeof chooseChanges>

export const chooseStage = (
	h: H,
	configure: ConfigureModel,
	connector: V2GcpConnector,
	options: Readonly<{
		title: ReadonlyArray<Html | string>
		metricsAvailable: boolean
		close: ReadonlyArray<ChildAttribute>
	}>,
): ReadonlyArray<Html> => {
	const changes = chooseChanges(connector, configure.chooseFlags)
	const { changed, scripted } = changes
	const saving = configure.isSaving
	const confirming = configure.confirm.isOpen
	return [
		configureHeader(h, options.title, 1),
		configurePanel(h, [
			collectFields(h, {
				flags: configure.chooseFlags,
				metricsAvailable: options.metricsAvailable,
				effect: changes.effect,
				logFilter: logFilter(h, configure, {
					sinkExists: connector.applied_logs_enabled === true,
					logRouter: logRouterUrl(connector),
				}),
			}),
		]),
		configureFooter(h, [
			...(changed.length > 0 && !scripted
				? [footerNote(h, ["Nothing to run after this: Google Cloud still has what it needs."])]
				: []),
			button(
				h,
				{
					variant: "outline",
					isDisabled: saving,
					slot: "dialog-close",
					attributes: saving ? [] : options.close,
				},
				["Cancel"],
			),
			button(
				h,
				{
					isLoading: saving && !confirming,
					attributes: [h.OnClick(toHub(GcpMessage.ClickedGcpChooseApply()))],
				},
				[changed.length === 0 ? "Continue" : scripted ? "Save and continue" : "Save"],
			),
		]),
	]
}

/** Rendered beside the wizard's dialog, not in it: each portal moves itself to `<body>`. */
export const chooseConfirm = (h: H, configure: ConfigureModel, connector: V2GcpConnector): Html =>
	confirmSave(h, configure, connector, chooseChanges(connector, configure.chooseFlags))

const named = (list: Changes["immediate"]): string =>
	Arr.join(
		Arr.map(list, ({ capability }) => Str.toLowerCase(CAPABILITIES[capability].title)),
		" and ",
	)

/** One save can turn one capability off and the other back on: the question names both. */
const confirmSave = (h: H, configure: ConfigureModel, connector: V2GcpConnector, changes: Changes): Html => {
	const { immediate, stopping, resuming } = changes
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
	const list = (term: string, lines: ReadonlyArray<string>): Html =>
		h.div(
			[],
			[
				h.dt([h.Class("font-medium")], [term]),
				...Arr.map(lines, (line) =>
					h.dd([h.Class(typographyClass({ tone: "muted", className: "text-pretty" }))], [line]),
				),
			],
		)
	return confirmDialog(h, {
		slotId: "gcp-configure-confirm",
		model: configure.confirm,
		toParentMessage: (message) => toHub(GcpMessage.GotGcpConfirmDialogMessage({ message })),
		isNested: true,
		tone: stopping.length > 0 ? "destructive" : "default",
		hasIcon: stopping.length > 0,
		title: [
			`Turn ${turned}`,
			" for ",
			GCP_SCOPE_NAMES[connector.scope_type],
			" ",
			h.span([h.Class("whitespace-nowrap")], [connector.scope_id]),
			"?",
		],
		// Turning off leaves something for the script to remove; turning back on leaves nothing to run.
		confirmLabel:
			stopping.length === 0
				? "Turn on"
				: resuming.length === 0
					? "Turn off and continue"
					: "Save and continue",
		onConfirm: toHub(GcpMessage.ConfirmedGcpSave()),
		isPending: configure.isSaving,
		children: [
			h.dl(
				[h.Class(FACTS)],
				[
					list(
						"In Maple",
						Arr.map(immediate, ({ capability, acts }) => CAPABILITIES[capability].now[acts]),
					),
					list(
						"In Google Cloud",
						Arr.map(immediate, ({ capability, acts }) => CAPABILITIES[capability].later[acts]),
					),
				],
			),
		],
	})
}
