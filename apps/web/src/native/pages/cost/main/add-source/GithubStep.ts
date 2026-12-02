// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's GitHub step: the organizations the GitHub App is installed on, each added
 * with a click. Its primary action connects one, while the org has none to pick.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { GithubCostInstallation } from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ListRow } from "@maple/views/kit/ListRow"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { ListGithubCostInstallations } from "../../../../queries/cost-page"
import { COST_PROVIDERS } from "../../shared/providers"
import {
	AddSourceFrame,
	CONNECT_GITHUB_HREF,
	ConnectionStep,
	ProviderMark,
	StepEvents,
	StepNote,
	StepPropsFields,
} from "./parts"

/** The public code of `GithubCostPermissionMissingError`: the organization lifts it in its GitHub App settings. */
export const GITHUB_PERMISSION_MISSING_CODE = "github_cost_permission_missing"

/**
 * The installation whose add failed, with the reason, shown in its row until the next try.
 * `needsPermission`: GitHub refused the billing read, which the organization fixes in GitHub.
 */
const Refusal = Schema.Struct({
	installationId: VcsInstallationId,
	message: Schema.String,
	needsPermission: Schema.Boolean,
})
type Refusal = typeof Refusal.Type

const Msg = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedAdd: { installationId: VcsInstallationId },
	ClickedBack: {},
	RequestedClose: {},
	SucceededAdd: { accountLogin: Schema.String },
	FailedAdd: { refusal: Refusal },
})
type Msg = typeof Msg.Type

/** Makes the installation's cost source, once GitHub lets Maple read its billing report. */
export class AddGithubCostSource extends Command.Service<AddGithubCostSource>()("cost/AddGithubSource", {
	args: { installationId: VcsInstallationId },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ installationId }) =>
					client.githubCost.add({ params: { installationId } }).pipe(
						Effect.match({
							onSuccess: (source) => Msg.SucceededAdd({ accountLogin: source.accountLogin }),
							onFailure: (raw) => {
								const failure = toLoadFailure(raw)
								return Msg.FailedAdd({
									refusal: {
										installationId,
										message: failureMessage(failure),
										needsPermission: failure.code === GITHUB_PERMISSION_MISSING_CODE,
									},
								})
							},
						}),
					),
		),
	)
}

export const GithubStepDef = Html.component({
	name: "CostGithubStep",
	props: Schema.Struct(StepPropsFields),
	model: Schema.Struct({
		read: Schema.Number,
		/** The installation an add is in flight for. */
		adding: Schema.NullOr(VcsInstallationId),
		refusal: Schema.NullOr(Refusal),
	}),
	message: Msg,
	events: StepEvents,
	queries: {
		installations: {
			query: ListGithubCostInstallations,
			args: ({ props, model }) => ({ orgId: props.orgId, opening: props.opening * 1000 + model.read }),
		},
	},
})

type H = Html.H<Msg>
type StepModel = Parameters<Parameters<typeof GithubStepDef.view>[0]>[1]

/** Why an installation that is not offered cannot be a source. */
const STATE_NOTE = {
	available: undefined,
	added: undefined,
	user_account: "Only organization accounts have a billing report.",
	inactive: "Suspended or removed in GitHub. Reconnect it first.",
} as const satisfies Record<GithubCostInstallation["state"], string | undefined>

const InstallationRow = (h: H, model: StepModel, installation: GithubCostInstallation) => {
	const refusal = model.refusal?.installationId === installation.installationId ? model.refusal : null
	const note = STATE_NOTE[installation.state]
	const trailing =
		installation.state === "available"
			? Button(
					h,
					{
						variant: "outline",
						size: "sm",
						isLoading: model.adding === installation.installationId,
						isDisabled: model.adding !== null,
					},
					["Add"],
				)
					.attr("aria-label", `Add ${installation.accountLogin}`)
					.on("click", Msg.ClickedAdd({ installationId: installation.installationId }))
			: installation.state === "added"
				? Badge(h, { variant: "muted", size: "sm" }).children("Added")
				: undefined
	return VStack(h, { as: "li", gap: "1" })
		.key(installation.installationId)
		.children(
			ListRow(h, {
				leading: ProviderMark(h, COST_PROVIDERS.github),
				title: installation.accountLogin,
				meta: note,
				wrapMeta: true,
				trailing,
			}),
			refusal !== null &&
				Typography(h, {
					size: "xs",
					tone: "destructive",
					as: "p",
					className: "px-2 pb-2 font-prose",
				})
					.attr("role", "alert")
					.children(
						refusal.message,
						// Only a missing permission is fixed in GitHub: an outage or a missing role is not.
						refusal.needsPermission && " ",
						refusal.needsPermission &&
							TextLink(h, {
								href: installation.settingsUrl,
								tone: "inherit",
								className: "underline",
							})
								.attrs({ target: "_blank", rel: "noreferrer" })
								.children("Open the GitHub App settings"),
					),
		)
}

const Installations = (h: H, model: StepModel, installations: ReadonlyArray<GithubCostInstallation>) =>
	Arr.isReadonlyArrayNonEmpty(installations)
		? [
				VStack(h, { gap: "3" }).children(
					VStack(h, { as: "ul", gap: "0" }).children(
						Arr.map(installations, (installation) => InstallationRow(h, model, installation)),
					),
					StepNote(h).children(
						"Missing an organization? ",
						TextLink(h, {
							href: CONNECT_GITHUB_HREF,
							tone: "inherit",
							className: "underline",
						}).children("Connect it to Maple"),
						" first.",
					),
				),
			]
		: // The way on is the step's primary action, in the footer beside Back.
			[
				StepNote(h, "sm").children(
					"No GitHub organization is connected to Maple yet. Connect one, then add it here as a cost source.",
				),
			]

/** The GithubStep init, update and view; tests make it again over a seeded Model. */
export const githubStepImpl: Parameters<typeof GithubStepDef.make>[0] = {
	init: ($) => $.set({ read: 0, adding: null, refusal: null }),
	update: {
		ClickedRetry: ($) => $.evolve({ read: $.model.read + 1 }),
		ClickedBack: ($) => ($.model.adding !== null ? $.model : $.emit(StepEvents.ClickedBack())),
		RequestedClose: ($) => ($.model.adding !== null ? $.model : $.emit(StepEvents.RequestedClose())),
		ClickedAdd: ($, { installationId }) =>
			$.model.adding !== null
				? $.model
				: $.evolve({ adding: installationId, refusal: null })
						.run(AddGithubCostSource.make({ installationId }))
						.emit(StepEvents.ChangedSaving({ isSaving: true })),
		SucceededAdd: ($, { accountLogin }) =>
			$.evolve({ adding: null })
				.emit(StepEvents.ChangedSaving({ isSaving: false }))
				.emit(
					StepEvents.Added({
						title: "GitHub added",
						description: `The first sync of ${accountLogin} runs within a few minutes.`,
					}),
				),
		// A refused add keeps the dialog open with GitHub's reason in the installation's row.
		FailedAdd: ($, { refusal }) =>
			$.evolve({ adding: null, refusal }).emit(StepEvents.ChangedSaving({ isSaving: false })),
	},
	view: (h, model) =>
		AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: () =>
				ConnectionStep(h, {
					title: "Add GitHub",
					trail: "GitHub",
					description:
						"Maple reads an organization's billed usage through the GitHub App it already has. No key is needed.",
					read: h.queries.installations,
					readingLabel: "Reading your GitHub organizations",
					onRetry: Msg.ClickedRetry(),
					content: ({ installations }) => Installations(h, model, installations),
					primary: ({ installations }) =>
						Arr.isReadonlyArrayNonEmpty(installations)
							? null
							: { label: "Connect GitHub", href: CONNECT_GITHUB_HREF },
					onBack: Msg.ClickedBack(),
					isBusy: model.adding !== null,
				}),
		}),
}

export const GithubStepNoDeps = GithubStepDef.make(githubStepImpl)

export const GithubStep = GithubStepNoDeps.pipe(
	Component.provide([ListGithubCostInstallations.layer, AddGithubCostSource.layer]),
)
