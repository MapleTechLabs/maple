/** The Clerk org switcher's messages and the requests behind a switch and a new org. */
import { Command, UiSchema } from "effect/ui"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { createOrganization, openOrganization } from "../root/shell/org-switcher"

/** The switch Clerk refused, kept to try it again. */
export const SwitchFailure = Schema.Struct({
	orgId: Schema.String,
	targetUrl: Schema.NullOr(Schema.String),
	message: Schema.String,
})

export const OrgSwitcherMessage = UiSchema.TaggedEnum({
	PickedMenuItem: { value: Schema.String },
	RequestedCloseCreate: {},
	ChangedName: { value: Schema.String },
	PickedRegion: { value: Schema.String },
	MovedRegion: { value: Schema.String },
	SubmittedCreate: {},
	SucceededCreateOrganization: { orgId: Schema.String },
	FailedCreateOrganization: { message: Schema.String },
	CompletedSwitchOrganization: {},
	FailedSwitchOrganization: SwitchFailure.fields,
	ClosedSwitchFailure: {},
	ClickedRetrySwitch: {},
	CompletedFocusRegion: {},
	/** The sidebar switcher's namespace search. */
	ChangedNamespaceQuery: { value: Schema.String },
	PickedSubmenuItem: { value: Schema.String },
	ChangedMenuOpen: { open: Schema.Boolean },
})

/** What the sidebar switcher tells the root: a namespace pinned (`null` for all), or the menu opened. */
export const OrgSwitcherEvents = UiSchema.TaggedEnum({
	PickedNamespace: { namespace: Schema.NullOr(Schema.String) },
	OpenedMenu: {},
})
export type OrgSwitcherMessage = typeof OrgSwitcherMessage.Type

/** `setActive`, then a reload of this dashboard or the org's region's app (`targetUrl`). */
export class SwitchOrganization extends Command.Service<SwitchOrganization>()(
	"org-switcher/SwitchOrganization",
	{
		args: { orgId: Schema.String, targetUrl: Schema.NullOr(Schema.String) },
		success: OrgSwitcherMessage,
	},
) {
	static readonly layer = this.toLayer(({ orgId, targetUrl }) =>
		openOrganization(orgId, targetUrl).pipe(
			Effect.as(OrgSwitcherMessage.CompletedSwitchOrganization()),
			Effect.catch((error) =>
				Effect.succeed(
					OrgSwitcherMessage.FailedSwitchOrganization({ orgId, targetUrl, message: error.message }),
				),
			),
		),
	)
}

/** `organizationCreation.create`: the new org's id, or the API's message. */
export class CreateOrganization extends Command.Service<CreateOrganization>()(
	"org-switcher/CreateOrganization",
	{
		args: { name: Schema.String, region: MapleRegion },
		success: OrgSwitcherMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ name, region }) =>
				createOrganization(name, region).pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.map((orgId) => OrgSwitcherMessage.SucceededCreateOrganization({ orgId })),
					Effect.catch((error) =>
						Effect.succeed(
							OrgSwitcherMessage.FailedCreateOrganization({ message: error.message }),
						),
					),
				)
		}),
	)
}
