// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Railway's card view, as `view-railway` and `view-railway-token`. */
import type { Html } from "@effect/ui/html"
import { RailwayConnectRequest, type RailwayIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import * as Field from "@maple/views/kit/Field"
import { Input } from "@maple/views/kit/Input"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column.helpers"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { unsyncedEnvironments } from "../../../../page/infra-integrations/railway/integration/railway"
import { providerBrand } from "../../../../page/kit/providers"
import { IntegrationNotice, WhereToFind } from "../../../kit/ConnectFlowParts"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import {
	ConnectedIntegrationCard,
	DisconnectButton,
	IntegrationActions,
	IntegrationAlertNotice,
	IntegrationErrorNotice,
	IntegrationStatusCard,
} from "../detail/IntegrationCard"
import { disconnectStateOf, type ProviderCardProps } from "../detail/provider-card"
import { RailwayCardMessage as Msg, type RailwayCardModel } from "./railway-model"

type H = Html.H<Msg>
type Props = ProviderCardProps

const BRAND = providerBrand("railway")
const TOKENS_URL = "https://railway.com/account/tokens"
const IDS: Field.FieldIds = {
	control: "railway-token",
	label: "railway-token-label",
	error: "railway-token-error",
	description: "railway-token-description",
}

const decodeConnectRequest = Schema.decodeUnknownOption(RailwayConnectRequest)

/** The token form: Update credential, or the way back once Railway rejects the saved token. */
export const RailwayTokenForm = (
	h: H,
	form: RailwayCardModel["connect"],
	options: Readonly<{ mode: "connect" | "rotate"; canCancel: boolean }>,
) => {
	const trimmed = Str.trim(form.token.value)
	const isValid = Option.isSome(decodeConnectRequest({ token: trimmed }))
	const isTokenInvalid = trimmed.length > 0 && !isValid
	const hasError = !form.isSubmitting && form.error !== null
	const state = Field.stateOf(form.token, hasError)
	return h.form
		.class("flex w-full flex-col gap-4 text-left")
		.on("submit", Msg.SubmittedToken())
		.children(
			Field.Field(h, { className: "items-stretch gap-2", state }).children(
				HStack(h, { gap: "2", justify: "between" }).children(
					Field.FieldLabel(h, { ids: IDS, state }).children("Account or workspace token"),
					WhereToFind(h, "Create a token in Railway", TOKENS_URL),
				),
				Input(h, { id: IDS.control, type: "password", fieldState: state })
					.attrs({ autocomplete: "off", placeholder: "Paste a Railway API token" })
					.value(form.token.value)
					.on("input", ({ value }) => Msg.ChangedToken({ value }))
					.on("focus", Msg.FocusedToken())
					.on("blur", Msg.BlurredToken())
					.attrs({ "aria-labelledby": IDS.label, "aria-invalid": hasError ? "true" : undefined }),
				hasError
					? Field.FieldError(h, { ids: IDS, state })
							.attr("role", "alert")
							.children(form.error ?? "")
					: Field.FieldDescription(h, { ids: IDS, state }).children(
							isTokenInvalid
								? "A Railway token is between 8 and 512 characters."
								: "Project tokens only see one environment, so Maple asks for an account or workspace token.",
						),
			),
			HStack(h, { gap: "2", wrap: true }).children(
				Button(h, { type: "submit", isDisabled: !isValid, isLoading: form.isSubmitting }, [
					options.mode === "rotate" ? "Update token" : "Check token",
				]),
				options.canCancel &&
					Button(h, { variant: "outline", isDisabled: form.isSubmitting }, ["Cancel"]).on(
						"click",
						Msg.ClickedRotateCancel(),
					),
			),
		)
}

const lastSyncCell = (h: H, props: Props, environment: RailwayIntegrationStatus["environments"][number]) =>
	environment.lastSyncedAt !== null
		? RelativeTime(h, { value: environment.lastSyncedAt, nowMs: props.nowMs, timeZone: props.timeZone })
		: environment.lastError !== null
			? "Failed"
			: HStack(h, { gap: "1", inline: true, as: "span" }).children(Spinner(h, undefined, 12), "Syncing")

const environmentsTable = (h: H, props: Props, status: RailwayIntegrationStatus) =>
	DataTable(
		h,
		{ ariaLabel: "Railway environments" },
		[
			ColumnHead(h, { label: "Environment", width: columnClass({ min: "48" }) }),
			ColumnHead(h, { label: "Services", width: "w-20", align: "right" }),
			ColumnHead(h, { label: "Last sync", width: "w-32", align: "right" }),
		],
		status.environments.length === 0
			? [DataTableEmpty(h, ["This token can't see any projects yet"])]
			: Arr.map(status.environments, (environment) =>
					HStack(h, {
						gap: "4",
						className: typographyClass({ size: "sm", className: stripClass("row") }),
					}).children(
						VStack(h, { grow: true, as: "span", className: "w-0 min-w-48" }).children(
							Typography(h, { truncate: true }).children(
								environment.projectName,
								Typography(h, { tone: "muted" }).children(
									" ",
									"/ ",
									environment.environmentName,
								),
							),
							environment.lastError !== null &&
								TruncatedText(h, {
									text: environment.lastError,
									className: typographyClass({ size: "xs", tone: "error" }),
								}),
						),
						h.span
							.class("w-20 shrink-0 text-right tabular-nums text-muted-foreground")
							.children(String(environment.serviceCount)),
						h.span
							.class("w-32 shrink-0 text-right text-xs text-muted-foreground")
							.children(lastSyncCell(h, props, environment)),
					),
				),
	)

const connectedView = (h: H, props: Props, model: RailwayCardModel, status: RailwayIntegrationStatus) => {
	const failing = Arr.filter(status.environments, (environment) => environment.lastError !== null).length
	const queued = status.authFailed ? 0 : unsyncedEnvironments(status)
	return ConnectedIntegrationCard(h, {
		disconnect: {
			provider: "railway",
			...disconnectStateOf<Msg>(props, {
				onClose: Msg.ClosedDisconnect(),
				onConfirm: Msg.ConfirmedDisconnect(),
			}),
		},
		brand: BRAND,
		title: "Railway",
		badge: status.authFailed
			? Badge(h, { variant: "crit" }).children("Token rejected")
			: failing > 0
				? Badge(h, { variant: "warn" }).children("Needs attention")
				: StatusBadge(h, "connected"),
		summary: [
			status.workspaceNames !== null && status.workspaceNames !== ""
				? `${status.workspaceNames} · `
				: "",
			countLabel(status.environments.length, "environment"),
			...(status.lastSyncedAt !== null
				? [
						" · ",
						RelativeTime(h, {
							value: status.lastSyncedAt,
							nowMs: props.nowMs,
							timeZone: props.timeZone,
							prefix: "synced",
						}),
					]
				: []),
			queued > 0 ? ` · ${queued} waiting for their first sync` : "",
		],
		notice: status.authFailed
			? IntegrationAlertNotice(
					h,
					"Railway rejected the saved token, so polling is paused. Paste a new token to resume.",
				)
			: status.lastError !== null
				? IntegrationErrorNotice(h, "Last error: ", status.lastError)
				: null,
		actions:
			model.isRotating || status.authFailed
				? RailwayTokenForm(h, model.connect, { mode: "rotate", canCancel: !status.authFailed })
				: IntegrationActions(h, [
						LinkButton(h, { size: "sm", href: hrefOf(AppRoute.InfraRailway({ search: {} })) }, [
							"View metrics",
						]),
						Button(h, { size: "sm", variant: "outline", isLoading: model.isSyncing }, [
							"Sync now",
						]).on("click", Msg.ClickedSync()),
						Button(h, { size: "sm", variant: "outline" }, ["Update credential"]).on(
							"click",
							Msg.ClickedRotate(),
						),
						DisconnectButton(h, {
							isPending: props.disconnect.isPending,
							onClick: Msg.ClickedDisconnect(),
						}),
					]),
		table: environmentsTable(h, props, status),
	})
}

/** A source page whose token was removed: the way back is the connect flow. */
const railwayReconnect = (h: H) =>
	IntegrationNotice(h, {
		message: "Railway is not connected.",
		action: LinkButton(
			h,
			{ size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: { integration: "railway" } })) },
			["Reconnect"],
		),
	})

export const railwayCardView = (
	h: H,
	props: Props,
	model: RailwayCardModel,
	status: Keyed<RailwayIntegrationStatus, LoadFailure>,
) =>
	IntegrationStatusCard(h, status, {
		failureTitle: "Couldn't load the Railway integration",
		onRetry: Msg.ClickedRetry(),
		render: (loaded) => (loaded.connected ? connectedView(h, props, model, loaded) : railwayReconnect(h)),
	})
