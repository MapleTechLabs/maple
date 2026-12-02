// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The collector install dialog (Effect UI), as `page/infra/kit/install-modal`: Kubernetes, Docker and
 * Host snippets carrying the org's private ingest key, masked until revealed. The parent owns `open`
 * and hears `RequestedClose`; the key is read when the modal mounts, open or not.
 */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { InstallTab, INSTALL_TABS } from "../../../../page/infra/kit/install-modal"
import { DOCKER_RECIPES, HOST_RECIPES, KUBERNETES_RECIPES } from "../../../../page/infra/kit/install-snippets"
import { docsUrl } from "../../../../page/kit/docs"
import { maskSecret, type RecipeKey } from "../../../../page/kit/install-recipe"
import { TOOL_MARKS, ToolId } from "../../../../page/kit/tool-marks"
import { initRecipe, InstallRecipeView, RecipeState, toggleFile } from "../../../kit/InstallRecipe"
import { ReadInstallIngestKey } from "../../../queries/infra"

export const InstallModalProps = Schema.Struct({
	id: Schema.String,
	orgId: Schema.String,
	defaultTab: InstallTab,
	open: Schema.Boolean,
})
export type InstallModalProps = typeof InstallModalProps.Type

export const InstallModalEvents = UiSchema.TaggedEnum({ RequestedClose: {} })

const InstallModalMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	SelectedTab: { value: Schema.String },
	ClickedMethod: { method: ToolId },
	ClickedToggleReveal: {},
	ClickedToggleFile: { id: Schema.String },
})
type InstallModalMessage = typeof InstallModalMessage.Type

const InstallModalModel = Schema.Struct({ tab: Schema.NullOr(InstallTab), recipe: RecipeState })

const TABS = {
	kubernetes: {
		tool: "kubernetes",
		recipes: KUBERNETES_RECIPES,
		intro: "Maple's Helm chart runs a DaemonSet for node and kubelet metrics, and one deployment for cluster-wide signals.",
	},
	docker: {
		tool: "docker",
		recipes: DOCKER_RECIPES,
		intro: "One container with read-only access to the Docker socket. It reports CPU, memory, network and block I/O for every container, and accepts app OTLP on 4317 and 4318.",
	},
	hosts: {
		tool: "host",
		recipes: HOST_RECIPES,
		intro: "For any Linux, macOS or Windows machine outside Kubernetes. On Kubernetes, the Helm chart already reports every node.",
	},
} as const

const isInstallTab = Schema.is(InstallTab)

/** The key the recipe steps carry; a failed read keeps every command that needs it out of view. */
export const recipeKeyOf = (result: AsyncResult.AsyncResult<string, LoadFailure>): RecipeKey => {
	const key = AsyncResult.isSuccess(result) ? result.value : ""
	return {
		isLoading: AsyncResult.isInitial(result),
		value: key,
		masked: key === "" ? undefined : maskSecret(key),
		unavailable: AsyncResult.isFailure(result)
			? "Maple couldn't load your org's ingest key, so this command can't be shown. A member who can view ingest keys can copy it from Settings → Ingestion."
			: undefined,
	}
}

type H = Html.H<InstallModalMessage>

const keyNote = (h: H) => [
	"This command carries your org's ",
	Typography(h, { weight: "medium", tone: "foreground" }).children("private ingest key"),
	". Rotate it in Settings → Ingestion if it leaks.",
]

const docsOf = (tab: InstallTab) =>
	docsUrl(tab === "docker" ? "docker" : tab === "hosts" ? "hosts" : "kubernetes")

const InstallModalDef = Html.component({
	name: "InstallModal",
	props: InstallModalProps,
	model: InstallModalModel,
	message: InstallModalMessage,
	events: InstallModalEvents,
	queries: { key: { query: ReadInstallIngestKey, args: ({ props }) => ({ orgId: props.orgId }) } },
})

/** Closing re-masks the key, folds the files and restores the caller's tab, so each open starts the same way. */
export const InstallModal = InstallModalDef.make({
	init: () => ({ tab: null, recipe: initRecipe() }),
	update: {
		RequestedClose: ($) =>
			$.set({ tab: null, recipe: initRecipe() }).emit(InstallModalEvents.RequestedClose()),
		SelectedTab: ($, { value }) => (isInstallTab(value) ? $.evolve({ tab: value }) : $.model),
		ClickedMethod: ($, { method }) => $.evolve({ recipe: { ...$.model.recipe, method } }),
		ClickedToggleReveal: ($) =>
			$.evolve({ recipe: { ...$.model.recipe, isRevealed: !$.model.recipe.isRevealed } }),
		ClickedToggleFile: ($, { id }) => $.evolve({ recipe: toggleFile($.model.recipe, id) }),
	},
	view: (h, model) => {
		const { id } = h.props
		const tab = model.tab ?? h.props.defaultTab
		const key = recipeKeyOf(h.queries.key)
		const panel = (value: string) =>
			isInstallTab(value)
				? [
						Typography(h, { size: "sm", tone: "muted", as: "p" }).children(TABS[value].intro),
						...InstallRecipeView(h, {
							state: model.recipe,
							idPrefix: `${id}-${value}`,
							recipes: TABS[value].recipes,
							key,
							keyNote: keyNote(h),
							onMethod: (method) => InstallModalMessage.ClickedMethod({ method }),
							onToggleReveal: InstallModalMessage.ClickedToggleReveal(),
							onToggleFile: (file) => InstallModalMessage.ClickedToggleFile({ id: file }),
						}),
					]
				: []
		return Dialog(h, {
			key: `${id}-dialog`,
			props: { id, kind: "dialog", open: h.props.open, hasTrigger: false },
			onEmit: (event) =>
				event._tag === "RequestedClose" ? InstallModalMessage.RequestedClose() : undefined,
			view: (dialog) =>
				DialogPortal(h, dialog, { className: "max-w-3xl overflow-hidden" })?.children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", id).children("Install a collector"),
						DialogDescription(h, "dialog", id).children(
							"Pick where your workloads run. Each path uses your org's ingest key and starts reporting within about a minute.",
						),
					),
					DialogPanel(h, "dialog", id).children(
						h.div.class("min-w-0").children(
							TabsView(h, {
								key: "install-tabs",
								idBase: 0,
								values: INSTALL_TABS,
								selected: tab,
								labels: ["Kubernetes", "Docker", "Host"],
								tabContent: (value, label) =>
									isInstallTab(value)
										? [Icon(h, TOOL_MARKS[TABS[value].tool].icon, { size: 14 }), label]
										: [label],
								variant: "underline",
								ariaLabel: "Where the collector runs",
								wrapList: (list) => h.div.class("border-b border-border").children(list),
								panelClassName: "space-y-5 pt-3",
								panel,
								onSelect: (value) => InstallModalMessage.SelectedTab({ value }),
							}),
						),
					),
					DialogFooter(h, "dialog").children(
						dialog.close(Button(h, { variant: "outline" }, ["Close"])),
						LinkButton(h, { variant: "outline", href: docsOf(tab) }, ["View docs"]).attrs({
							target: "_blank",
							rel: "noopener noreferrer",
							"aria-label": "View docs",
						}),
					),
				) ?? h.text(""),
		})
	},
})
