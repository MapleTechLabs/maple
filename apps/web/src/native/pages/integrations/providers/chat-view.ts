// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat card's view, as `page/integrations/view-chat-card`, `view-chat` and `view-chat-features`. */
import type { Html } from "@effect/ui/html"
import type { ChatConnectorManifest } from "@maple/chat-platform/manifests"
import type { V2ChatConnector, V2ChatConnectorList, V2ChatWorkspace } from "@maple/domain/http/v2"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@maple/views/kit/Item"
import { ManifestGlyph } from "@maple/views/kit/ManifestGlyph"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { chatEntry, chatManifestOf } from "../../../../page/integrations/catalog"
import { type ChatCardModel, connectorStatusOf, savedChatFeatures } from "../../../../page/integrations/chat"
import { initFeatureSwitches, shownSwitches } from "../../../../page/integrations/feature-switches"
import { FeaturePanel, type FeatureRow } from "../../../kit/FeatureList"
import {
	type BrandGlyphs,
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { entryBrandOf } from "../../../kit/IntegrationEntry"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import { ConnectedIntegrationCard, DisconnectConfirm } from "../detail/IntegrationCard"
import { manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { ChatCardMessage as Msg, connectorOfProps } from "./chat-messages"

// Admin gating is hardcoded as on the Foldkit card (self-hosted is the root admin); only the
// switches read the viewer's grants.
const IS_ADMIN = true

type H = Html.H<Msg>

/** The account link row's padding; the Foldkit card draws it with this too until it goes. */
export const IDENTITY_ROW_CLASS = "gap-3 px-4 py-3"
type Props = ProviderCardProps

/** The mark in `currentColor`, for the filled button and the dim backers. */
const monoGlyph = (h: H, manifest: ChatConnectorManifest, size = 24) =>
	ManifestGlyph(h, manifest.icon, size, { monochrome: true })

const loadingCard = (h: H) =>
	IntegrationEmptyCard(h).children(
		Skeleton(h, { className: "size-14 rounded-xl" }),
		Skeleton(h, { className: "h-4 w-72 max-w-full" }),
		Skeleton(h, { className: "h-9 w-36 rounded-md" }),
	)

/** The viewer's own chat account. */
const identityRow = (h: H, model: ChatCardModel, platform: string, identity: V2ChatConnector["identity"]) => {
	const shown = identity === undefined ? undefined : (identity.display_name ?? identity.external_user_id)
	return Item(h, { variant: "card", className: IDENTITY_ROW_CLASS }).children(
		ItemContent(h, "gap-0.5").children(
			ItemTitle(h).children("Your ", platform, " account"),
			ItemDescription(h, typographyClass({ size: "2xs", truncate: true }), shown).children(
				shown === undefined
					? `Link it so Maple knows it's you acting from ${platform}.`
					: `Linked as ${shown}`,
			),
		),
		ItemActions(h).children(
			Button(h, { size: "sm", variant: "outline", isLoading: model.identityBusy }, [
				identity === undefined ? "Link your account" : "Unlink",
			]).on("click", Msg.ClickedIdentity()),
		),
	)
}

const featureRows = (model: ChatCardModel, workspace: V2ChatWorkspace): ReadonlyArray<FeatureRow<Msg>> => {
	const state = model.featuresWorkspaceId === workspace.id ? model.features : initFeatureSwitches
	const shown = shownSwitches(state, savedChatFeatures(workspace))
	return Arr.map(INTEGRATION_FEATURES.chat, (spec) => {
		const flag = `${spec.id}Enabled` as const
		return {
			spec,
			isChecked: shown[flag],
			isDisabled: model.features.isSaving,
			onToggle: Msg.ToggledFeature({ workspaceId: workspace.id, flag }),
		}
	})
}

const notConnected = (
	h: H,
	model: ChatCardModel,
	manifest: ChatConnectorManifest,
	glyphs: BrandGlyphs<Msg>,
	available: boolean,
) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, entryBrandOf(chatEntry(manifest)), glyphs),
			IntegrationEmptyHint(h, [manifest.description]),
			Button(
				h,
				{
					isDisabled: !IS_ADMIN || !available || model.busy !== null,
					isLoading: model.busy === "install",
				},
				[monoGlyph(h, manifest), `Add to ${manifest.name}`],
			).on("click", Msg.ClickedInstall()),
			IntegrationEmptyFooter(h, [
				!available
					? `${manifest.name} is not configured in this Maple deployment. Contact support.`
					: `You'll approve the install in ${manifest.name}.`,
			]),
		),
	)

const workspaceCard = (
	h: H,
	props: Props,
	model: ChatCardModel,
	manifest: ChatConnectorManifest,
	supportsIdentity: boolean,
	workspace: V2ChatWorkspace,
) => [
	ConnectedIntegrationCard(h, {
		disconnect: null,
		brand: entryBrandOf(chatEntry(manifest)),
		brandGlyph: ManifestGlyph(h, manifest.icon, 22),
		title: workspace.name,
		titleClassName: "min-w-0 [overflow-wrap:anywhere]",
		badge: StatusBadge(h, "connected"),
		titleWraps: false,
		summary: [
			supportsIdentity
				? `Linked to your organization. Maple answers only people who have linked their ${manifest.name} account, as their own Maple user.`
				: `Linked to your organization, for everyone in this workspace. No ${manifest.name} account is tied to an individual Maple user.`,
		],
		body: [
			RelativeTime(h, {
				value: workspace.created_at,
				nowMs: props.nowMs,
				timeZone: props.timeZone,
				prefix: "Connected",
				className: typographyClass({ size: "2xs", tone: "muted" }),
			}),
		],
		actions: h.div.children(
			Button(h, { size: "sm", variant: "outline", isDisabled: !IS_ADMIN || model.busy !== null }, [
				"Disconnect",
			]).on("click", Msg.ClickedDisconnect({ workspaceId: workspace.id })),
		),
	}),
	FeaturePanel(h, {
		idPrefix: `chat-feature-${workspace.id}`,
		title: "What Maple does here",
		rows: featureRows(model, workspace),
		error: model.featuresWorkspaceId === workspace.id ? model.features.error : null,
		lockReason: manageLockOf(props),
	}),
]

/** The card of the chat connector the page shows. */
export const chatCardView = (
	h: H,
	props: Props,
	model: ChatCardModel,
	status: Keyed<V2ChatConnectorList, LoadFailure>,
) => {
	const connector = connectorOfProps(props)
	const manifest = connector === null ? undefined : chatManifestOf(connector)
	if (manifest === undefined) return h.text("")
	const connectorStatus = connectorStatusOf(status, connector)
	const data = status.data
	if (connectorStatus === null && (AsyncData.isIdle(data) || AsyncData.isLoading(data)))
		return loadingCard(h)
	if (connectorStatus === null && AsyncData.isFailure(data))
		return ErrorState(h, {
			failure: data.error,
			title: `Couldn't load the ${manifest.name} integration`,
			onRetry: Msg.ClickedRetry(),
		})
	const glyphs: BrandGlyphs<Msg> = {
		glyph: (size) => ManifestGlyph(h, manifest.icon, size),
		backer: (size) => monoGlyph(h, manifest, size),
	}
	const workspaces = connectorStatus?.workspaces ?? []
	const available = connectorStatus?.available === true
	if (workspaces.length === 0) return notConnected(h, model, manifest, glyphs, available)
	const supportsIdentity = connectorStatus?.supports_identity === true
	const confirmName = Option.map(
		Arr.findFirst(workspaces, (workspace) => workspace.id === model.confirmId),
		(workspace) => workspace.name,
	)
	return VStack(h, { gap: "4" }).children(
		...Arr.flatMap(workspaces, (workspace) =>
			workspaceCard(h, props, model, manifest, supportsIdentity, workspace),
		),
		supportsIdentity ? identityRow(h, model, manifest.name, connectorStatus?.identity) : null,
		h.div.children(
			Button(
				h,
				{
					size: "sm",
					variant: "outline",
					isDisabled: !IS_ADMIN || !available || model.busy !== null,
					isLoading: model.busy === "install",
				},
				["Add another workspace"],
			).on("click", Msg.ClickedInstall()),
		),
		DisconnectConfirm(h, {
			provider: "chat",
			id: "integration-disconnect",
			open: props.disconnect.open,
			isPending: model.busy !== null && model.busy === model.confirmId,
			onClose: Msg.ClosedDisconnect(),
			onConfirm: Msg.ConfirmedDisconnect(),
			subject: Option.getOrUndefined(confirmName),
			description: `${Option.getOrElse(confirmName, () => "This workspace")} is unlinked from your organization immediately. Removing the bot from the workspace itself is done in ${manifest.name}.`,
		}),
	)
}
