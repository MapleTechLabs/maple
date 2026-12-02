// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's writes: each answers with the editor's message and has the page's reads fetched again. */
import { Command } from "@effect/ui"
import {
	StatusPageComponentId,
	StatusPageId,
	StatusPageIncidentId,
	StatusPageVisibility,
} from "@maple/domain"
import {
	StatusPageConfig,
	StatusPageDraftComponent,
	V2StatusPageComponentCreateParams,
	V2StatusPageIncidentCreateParams,
	V2StatusPageIncidentPostUpdateParams,
	V2StatusPageIncidentUpdateParams,
	V2StatusPageUpdateParams,
} from "@maple/domain/http/v2"
import { Effect, Redacted, Schema } from "effect"
import { saveMonitor } from "../../../../page/kit/uptime/commands"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { UptimeMonitorsTag } from "../../../queries/alerts"
import { MonitorsTag } from "../../../queries/alerts-core"
import { StatusPagesTag } from "../../../queries/status-pages"
import {
	applyPageConfig,
	checkCustomDomain,
	createIncident,
	deleteComponent,
	deleteIncident,
	deletePage,
	postIncidentUpdate,
	publishPage,
	removeCustomDomain,
	removePagePassword,
	reorderComponents,
	revokeBreakGlass,
	rotateBreakGlass,
	saveComponent,
	setCustomDomain,
	setPagePassword,
	updateIncident,
	updatePage,
} from "../api"
import { monitorPayloadFor } from "../shared/picker"
import { EditorMessage as Msg } from "./messages"

const pages = () => [StatusPagesTag]

/** The API client as the layer found it, for a body that runs later. */
const withClient = Effect.service(MapleApiV2Client)
const using =
	(client: MapleApiV2Client["Service"]) =>
	<A, E>(effect: Effect.Effect<A, E, MapleApiV2Client>) =>
		Effect.provideService(effect, MapleApiV2Client, client)

export class SaveEditorComponent extends Command.Service<SaveEditorComponent>()(
	"statusPageEditor/SaveComponent",
	{
		args: {
			pageId: StatusPageId,
			componentId: StatusPageComponentId,
			payload: V2StatusPageComponentCreateParams,
		},
		success: Msg,
		invalidates: pages,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, componentId, payload }) =>
					using(client)(saveComponent(pageId, componentId, payload)).pipe(
						Effect.match({
							onSuccess: (component) => Msg.SucceededSaveComponent({ component }),
							onFailure: (failure) => Msg.FailedSaveComponent({ failure }),
						}),
					),
		),
	)
}

export class ReorderEditorComponents extends Command.Service<ReorderEditorComponents>()(
	"statusPageEditor/Reorder",
	{
		args: { pageId: StatusPageId, componentIds: Schema.Array(StatusPageComponentId) },
		success: Msg,
		invalidates: pages,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, componentIds }) =>
					using(client)(reorderComponents(pageId, componentIds)).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededReorder(),
							onFailure: (failure) => Msg.FailedReorder({ failure }),
						}),
					),
		),
	)
}

export class DeleteEditorComponent extends Command.Service<DeleteEditorComponent>()(
	"statusPageEditor/DeleteComponent",
	{ args: { pageId: StatusPageId, componentId: StatusPageComponentId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, componentId }) =>
					using(client)(deleteComponent(pageId, componentId)).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededDeleteComponent(),
							onFailure: (failure) => Msg.FailedDeleteComponent({ failure }),
						}),
					),
		),
	)
}

/** A new HTTP check for a pasted URL, with the uptime form's defaults; the monitors are read again. */
export class CreateEditorMonitor extends Command.Service<CreateEditorMonitor>()(
	"statusPageEditor/CreateMonitor",
	{
		args: { session: Schema.Number, url: Schema.String },
		success: Msg,
		invalidates: () => [MonitorsTag, UptimeMonitorsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ session, url }) =>
					using(client)(saveMonitor(null, monitorPayloadFor(url))).pipe(
						Effect.match({
							onSuccess: (monitor) => Msg.SucceededCreateMonitor({ session, monitor }),
							onFailure: (failure) => Msg.FailedCreateMonitor({ session, failure }),
						}),
					),
		),
	)
}

/** Adds the picked components in order, one create each; the first failure stops the rest. */
export class AddEditorComponents extends Command.Service<AddEditorComponents>()(
	"statusPageEditor/AddComponents",
	{
		args: {
			session: Schema.Number,
			pageId: StatusPageId,
			components: Schema.Array(StatusPageDraftComponent),
		},
		success: Msg,
		invalidates: pages,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ session, pageId, components }) =>
					using(client)(
						Effect.forEach(components, (component) => saveComponent(pageId, null, component)),
					).pipe(
						Effect.match({
							onSuccess: (added) => Msg.SucceededAddComponents({ session, added }),
							onFailure: (failure) => Msg.FailedAddComponents({ session, failure }),
						}),
					),
		),
	)
}

export class CreateEditorIncident extends Command.Service<CreateEditorIncident>()(
	"statusPageEditor/CreateIncident",
	{ args: { payload: V2StatusPageIncidentCreateParams }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ payload }) =>
					using(client)(createIncident(payload)).pipe(
						Effect.match({
							onSuccess: (incident) => Msg.SucceededCreateIncident({ incident }),
							onFailure: (failure) => Msg.FailedCreateIncident({ failure }),
						}),
					),
		),
	)
}

export class PostEditorIncidentUpdate extends Command.Service<PostEditorIncidentUpdate>()(
	"statusPageEditor/PostUpdate",
	{
		args: { incidentId: StatusPageIncidentId, payload: V2StatusPageIncidentPostUpdateParams },
		success: Msg,
		invalidates: pages,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ incidentId, payload }) =>
					using(client)(postIncidentUpdate(incidentId, payload)).pipe(
						Effect.match({
							onSuccess: (incident) => Msg.SucceededPostUpdate({ incident }),
							onFailure: (failure) => Msg.FailedPostUpdate({ failure }),
						}),
					),
		),
	)
}

export class PublishEditorIncident extends Command.Service<PublishEditorIncident>()(
	"statusPageEditor/PublishIncident",
	{ args: { incidentId: StatusPageIncidentId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ incidentId }) =>
					using(client)(updateIncident(incidentId, { published: true })).pipe(
						Effect.match({
							onSuccess: (incident) => Msg.SucceededPublishIncident({ incident }),
							onFailure: (failure) => Msg.FailedPublishIncident({ incidentId, failure }),
						}),
					),
		),
	)
}

/** Saves an incident's title, impact and components; posts no update. */
export class SaveEditorIncident extends Command.Service<SaveEditorIncident>()(
	"statusPageEditor/SaveIncident",
	{
		args: { incidentId: StatusPageIncidentId, payload: V2StatusPageIncidentUpdateParams },
		success: Msg,
		invalidates: pages,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ incidentId, payload }) =>
					using(client)(updateIncident(incidentId, payload)).pipe(
						Effect.match({
							onSuccess: (incident) => Msg.SucceededSaveIncident({ incident }),
							onFailure: (failure) => Msg.FailedSaveIncident({ failure }),
						}),
					),
		),
	)
}

export class DeleteEditorIncident extends Command.Service<DeleteEditorIncident>()(
	"statusPageEditor/DeleteIncident",
	{ args: { incidentId: StatusPageIncidentId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ incidentId }) =>
					using(client)(deleteIncident(incidentId)).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededDeleteIncident({ incidentId }),
							onFailure: (failure) => Msg.FailedDeleteIncident({ failure }),
						}),
					),
		),
	)
}

export class SaveEditorSettings extends Command.Service<SaveEditorSettings>()(
	"statusPageEditor/SaveSettings",
	{ args: { pageId: StatusPageId, payload: V2StatusPageUpdateParams }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, payload }) =>
					using(client)(updatePage(pageId, payload)).pipe(
						Effect.match({
							onSuccess: (page) => Msg.SucceededSaveSettings({ page }),
							onFailure: (failure) => Msg.FailedSaveSettings({ failure }),
						}),
					),
		),
	)
}

export class PublishEditorPage extends Command.Service<PublishEditorPage>()("statusPageEditor/Publish", {
	args: { pageId: StatusPageId },
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(publishPage(pageId)).pipe(
						Effect.match({
							onSuccess: (result) => Msg.SucceededPublish({ result }),
							onFailure: (failure) => Msg.FailedPublish({ failure }),
						}),
					),
		),
	)
}

export class RotateEditorToken extends Command.Service<RotateEditorToken>()("statusPageEditor/RotateToken", {
	args: { pageId: StatusPageId },
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(rotateBreakGlass(pageId)).pipe(
						Effect.match({
							onSuccess: (token) => Msg.SucceededRotateToken({ token }),
							onFailure: (failure) => Msg.FailedRotateToken({ failure }),
						}),
					),
		),
	)
}

export class RevokeEditorToken extends Command.Service<RevokeEditorToken>()("statusPageEditor/RevokeToken", {
	args: { pageId: StatusPageId },
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(revokeBreakGlass(pageId)).pipe(
						Effect.match({
							onSuccess: (page) => Msg.SucceededRevokeToken({ page }),
							onFailure: (failure) => Msg.FailedRevokeToken({ failure }),
						}),
					),
		),
	)
}

/** The page password; redacted, so it never reaches a span or the message log. */
export class SetEditorPassword extends Command.Service<SetEditorPassword>()("statusPageEditor/SetPassword", {
	args: { pageId: StatusPageId, password: Schema.Redacted(Schema.String) },
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, password }) =>
					using(client)(setPagePassword(pageId, Redacted.value(password))).pipe(
						Effect.match({
							onSuccess: (page) => Msg.SucceededAccessChange({ action: "password", page }),
							onFailure: (failure) => Msg.FailedAccessChange({ failure }),
						}),
					),
		),
	)
}

export class SaveEditorVisibility extends Command.Service<SaveEditorVisibility>()(
	"statusPageEditor/SaveVisibility",
	{ args: { pageId: StatusPageId, visibility: StatusPageVisibility }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, visibility }) =>
					using(client)(updatePage(pageId, { visibility })).pipe(
						Effect.match({
							onSuccess: (page) => Msg.SucceededAccessChange({ action: "visibility", page }),
							onFailure: (failure) => Msg.FailedAccessChange({ failure }),
						}),
					),
		),
	)
}

export class RemoveEditorPassword extends Command.Service<RemoveEditorPassword>()(
	"statusPageEditor/RemovePassword",
	{ args: { pageId: StatusPageId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(removePagePassword(pageId)).pipe(
						Effect.match({
							onSuccess: (page) =>
								Msg.SucceededAccessChange({ action: "removePassword", page }),
							onFailure: (failure) => Msg.FailedAccessChange({ failure }),
						}),
					),
		),
	)
}

export class ApplyEditorConfig extends Command.Service<ApplyEditorConfig>()("statusPageEditor/ApplyConfig", {
	args: {
		pageId: StatusPageId,
		config: StatusPageConfig,
		ifVersion: Schema.UndefinedOr(Schema.String),
	},
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, config, ifVersion }) =>
					using(client)(applyPageConfig(pageId, config, ifVersion)).pipe(
						Effect.match({
							onSuccess: (applied) => Msg.SucceededApplyJson({ config: applied }),
							onFailure: (failure) => Msg.FailedApplyJson({ failure }),
						}),
					),
		),
	)
}

export class DeleteEditorPage extends Command.Service<DeleteEditorPage>()("statusPageEditor/DeletePage", {
	args: { pageId: StatusPageId },
	success: Msg,
	invalidates: pages,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(deletePage(pageId)).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededDeletePage(),
							onFailure: (failure) => Msg.FailedDeletePage({ failure }),
						}),
					),
		),
	)
}

export class SetEditorCustomDomain extends Command.Service<SetEditorCustomDomain>()(
	"statusPageEditor/SetCustomDomain",
	{ args: { pageId: StatusPageId, hostname: Schema.String }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId, hostname }) =>
					using(client)(setCustomDomain(pageId, hostname)).pipe(
						Effect.match({
							onSuccess: (domain) => Msg.SucceededSetCustomDomain({ domain }),
							onFailure: (failure) => Msg.FailedSetCustomDomain({ failure }),
						}),
					),
		),
	)
}

export class CheckEditorCustomDomain extends Command.Service<CheckEditorCustomDomain>()(
	"statusPageEditor/CheckCustomDomain",
	{ args: { pageId: StatusPageId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(checkCustomDomain(pageId)).pipe(
						Effect.match({
							onSuccess: (domain) => Msg.SucceededCheckCustomDomain({ domain }),
							onFailure: (failure) => Msg.FailedCheckCustomDomain({ failure }),
						}),
					),
		),
	)
}

export class RemoveEditorCustomDomain extends Command.Service<RemoveEditorCustomDomain>()(
	"statusPageEditor/RemoveCustomDomain",
	{ args: { pageId: StatusPageId }, success: Msg, invalidates: pages },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			withClient,
			(client) =>
				({ pageId }) =>
					using(client)(removeCustomDomain(pageId)).pipe(
						Effect.match({
							onSuccess: (domain) => Msg.SucceededRemoveCustomDomain({ domain }),
							onFailure: (failure) => Msg.FailedRemoveCustomDomain({ failure }),
						}),
					),
		),
	)
}
