import {
	CostServiceLink,
	GithubCostInstallations,
	GithubCostSourceAdded,
	GithubCostSourceRemoved,
	PLANETSCALE_COST_RECONNECT_CODE,
	PlanetScaleCostSourceAdded,
	PlanetScaleCostSourceRemoved,
	PlanetScaleCostStatus,
	VercelCostSourceAdded,
	VercelCostSourceRemoved,
	VercelCostStatus,
	GcpCostStatus,
} from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/ui/field"
import { Array as Arr, Effect, Option, Result, Schema, String as Str } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { fromString } from "foldkit/url"
import {
	AddGithubCostSource,
	AddPlanetScaleCostSource,
	AddVercelCostSource,
	AddGcpCostSource,
	FetchGcpCostStatus,
	BreakdownInput,
	FacetsInput,
	FetchCostBreakdown,
	FetchCostFacets,
	FetchCostServiceLinks,
	FetchCostSources,
	FetchCostTimeseries,
	FetchCostTotals,
	FetchGithubCostInstallations,
	FetchPlanetScaleCostStatus,
	FetchVercelCostStatus,
	ReadCostGrants,
	RemoveGithubCostSource,
	RemoveAnthropicCostKey,
	RemoveCloudflareCostToken,
	RemoveMorphCostKey,
	RemoveOpenAiCostKey,
	RemoveOpenRouterCostKey,
	RemovePlanetScaleCostSource,
	RemoveVercelCostSource,
	ResolveWindow,
	SaveAnthropicCostKey,
	SaveCloudflareCostToken,
	SaveMorphCostKey,
	SaveOpenAiCostKey,
	SaveOpenRouterCostKey,
	TimeseriesInput,
	WindowInput,
} from "../page/cost/command"
import * as FeatureRequest from "../page/kit/feature-request"
import * as LinkDialog from "../page/cost/link-dialog"
import * as Combobox from "@maple/views/ui/combobox"
import { CostLinkMatch } from "@maple/domain/cost"
import { CostServiceLinkId } from "@maple/primitives"
import { Message as CostMessage } from "../page/cost/message"
import { Model as CostModel, type Search } from "../page/cost/model"
import { CredentialProvider } from "../native/pages/cost/shared/providers"
import * as Cost from "../page/cost/update"
import { view as costView } from "../page/cost/view"
import type { Resources } from "../platform/resources"
import { urlToAppRoute } from "../route"
import { perDimension } from "../native/pages/cost/shared/derive"
import {
	LAB_NOW_MS,
	LAB_SOURCES,
	LAB_TODAY,
	LAB_PLANETSCALE_ORGANIZATION,
	LAB_SERVICE_LINKS,
	LAB_VERCEL_TEAM,
	LabCredentialChange,
	type LabSourceChanges,
	credentialChangeAfter,
	labBreakdown,
	labGithubInstallations,
	labGithubLogin,
	labRemovedProviders,
	labSourcesWith,
	labTimeseries,
	labTotals,
} from "./cost-fixture"
import { LAB_CONTEXT } from "./gcp-host"
import { keepLocal } from "./local-commands"

// `/lab/cost`: the cost page, whole, over synthetic cost. Group by, sort, the row filters and the
// range all work: each read is answered from the fixture. `?state=` picks a start.

export const LabState = Schema.Literals([
	"populated",
	"filtered",
	"sources",
	"onramp",
	"pending",
	"error",
	"empty-window",
	"loading",
	"by-provider",
	"cloudflare",
	"by-resource",
	"by-service",
	"link-service",
	"change-link",
	"add-source",
	"add-source-added",
	"add-source-search",
	"add-source-no-match",
	"request-provider",
	"add-openrouter",
	"key-refused",
	"replace-key",
	"remove-source",
	"add-cloudflare",
	"token-refused",
	"token-too-broad",
	"replace-token",
	"remove-cloudflare",
	"model-vendors",
	"add-anthropic",
	"add-openai",
	"openai-no-spend",
	"add-morph",
	"morph-refused",
	"add-github",
	"github-refused",
	"github-none",
	"github-reading",
	"github-unread",
	"remove-github",
	"add-vercel",
	"vercel-not-connected",
	"vercel-refused",
	"remove-vercel",
	"add-planetscale",
	"planetscale-reconnect",
	"planetscale-not-connected",
	"planetscale-refused",
	"add-gcp",
	"gcp-filled",
	"gcp-pick",
	"gcp-not-connected",
	"gcp-refused",
	"remove-planetscale",
	"member",
	"member-onramp",
])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "populated",
	),
}))

export const Model = Schema.Struct({
	state: LabState,
	/** Pasted-credential providers added (true) or removed (false) since the state loaded. */
	credentials: Schema.Record(CredentialProvider, Schema.optionalKey(LabCredentialChange)),
	/** GitHub installations added (true) or removed (false) since the state loaded, by id. */
	github: Schema.Record(Schema.String, Schema.Boolean),
	/** Vercel added (true) or removed (false) since the state loaded; null before either. */
	vercel: Schema.NullOr(Schema.Boolean),
	/** The same for PlanetScale. */
	planetScale: Schema.NullOr(Schema.Boolean),
	/** The service links as the reader left them. */
	links: Schema.optionalKey(Schema.Array(CostServiceLink)),
	cost: CostModel,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({ GotCostMessage: { message: CostMessage } })
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>
/** What the lab answers from: the state it loaded in, and what the reader added or removed since. */
type World = Readonly<{ state: LabState }> & LabSourceChanges
type CostCommand = Command.Command<CostMessage, never, Resources>

const searchFor = (state: LabState): Search =>
	state === "filtered"
		? { groupBy: "region", cloud_service: ["Example Compute"] }
		: state === "by-provider"
			? { groupBy: "provider" }
			: state === "by-resource" || state === "link-service" || state === "change-link"
				? { groupBy: "resource" }
				: state === "by-service"
					? { groupBy: "service" }
					: state === "cloudflare"
						? { provider: ["cloudflare"] }
						: state === "model-vendors"
							? { provider: ["anthropic", "openai"], groupBy: "cloud_service" }
							: {}

/** The states that start with nothing connected, so the dialog offers every provider. */
const startsEmpty = (state: LabState): boolean =>
	state === "onramp" ||
	state === "member-onramp" ||
	state === "add-source" ||
	state === "add-source-search" ||
	state === "add-source-no-match" ||
	state === "request-provider" ||
	state === "add-openrouter" ||
	state === "key-refused" ||
	state === "add-cloudflare" ||
	state === "token-refused" ||
	state === "token-too-broad" ||
	state === "add-anthropic" ||
	state === "add-openai" ||
	state === "openai-no-spend" ||
	state === "add-morph" ||
	state === "morph-refused" ||
	state === "github-none" ||
	state === "github-reading" ||
	state === "github-unread" ||
	state === "add-vercel" ||
	state === "vercel-not-connected" ||
	state === "vercel-refused" ||
	state === "add-planetscale" ||
	state === "planetscale-reconnect" ||
	state === "planetscale-not-connected" ||
	state === "planetscale-refused" ||
	state === "add-gcp" ||
	state === "gcp-filled" ||
	state === "gcp-pick" ||
	state === "gcp-not-connected" ||
	state === "gcp-refused"

/** What the reader did before the state's screenshot: the clicks that open its dialog. */
const openingOf = (state: LabState): ReadonlyArray<CostMessage> => {
	switch (state) {
		case "add-source":
		case "add-source-added":
			return [CostMessage.ClickedAddSource()]
		case "add-source-search":
		case "add-source-no-match":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ChangedProviderSearch({
					value: state === "add-source-search" ? "api" : "mainframe",
				}),
			]
		case "request-provider":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ChangedProviderSearch({ value: "Hetzner" }),
				CostMessage.ClickedRequestProvider(),
				CostMessage.GotRequestMessage({
					message: FeatureRequest.Message.ChangedNote({
						value: "Cost per server and per project.",
					}),
				}),
			]
		case "add-openrouter":
			return [CostMessage.ClickedAddSource(), CostMessage.PickedProvider({ provider: "openrouter" })]
		case "key-refused":
			return submissionOf("openrouter", "sk-or-v1-0123456789abcdef0123456789")
		case "replace-key":
			return [CostMessage.ClickedReplaceCredential({ provider: "openrouter" })]
		case "remove-source":
			return removalOf("openrouter")
		case "add-cloudflare":
			return [CostMessage.ClickedAddSource(), CostMessage.PickedProvider({ provider: "cloudflare" })]
		case "token-refused":
		case "token-too-broad":
			return submissionOf("cloudflare", "cfut_0123456789abcdefghij0123456789")
		case "replace-token":
			return [CostMessage.ClickedReplaceCredential({ provider: "cloudflare" })]
		case "remove-cloudflare":
			return removalOf("cloudflare")
		case "add-anthropic":
			return [CostMessage.ClickedAddSource(), CostMessage.PickedProvider({ provider: "anthropic" })]
		case "add-openai":
			return [CostMessage.ClickedAddSource(), CostMessage.PickedProvider({ provider: "openai" })]
		case "openai-no-spend":
			return submissionOf("openai", "sk-admin-0123456789abcdefghij0123456789")
		case "add-morph":
			return [CostMessage.ClickedAddSource(), CostMessage.PickedProvider({ provider: "morph" })]
		case "morph-refused":
			return submissionOf("morph", "sk-0123456789abcdefghij0123456789")
		case "add-github":
		case "github-none":
		case "github-reading":
		case "github-unread":
			return [CostMessage.ClickedAddSource(), CostMessage.ClickedAddGithub()]
		case "github-refused":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ClickedAddGithub(),
				...Arr.map(
					Arr.filter(
						labGithubInstallations(LAB_SOURCES.synced).installations,
						(installation) => installation.state === "available",
					),
					({ installationId }) => CostMessage.ClickedAddGithubInstallation({ installationId }),
				),
			]
		case "remove-github":
			return removalOf("github")
		case "add-vercel":
		case "vercel-not-connected":
			return [CostMessage.ClickedAddSource(), CostMessage.ClickedAddVercel()]
		case "vercel-refused":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ClickedAddVercel(),
				CostMessage.ClickedConfirmAddVercel(),
			]
		case "remove-vercel":
			return removalOf("vercel")
		case "add-planetscale":
		case "planetscale-reconnect":
		case "planetscale-not-connected":
			return [CostMessage.ClickedAddSource(), CostMessage.ClickedAddPlanetScale()]
		case "planetscale-refused":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ClickedAddPlanetScale(),
				CostMessage.ClickedConfirmAddPlanetScale(),
			]
		case "remove-planetscale":
			return removalOf("planetscale")
		case "add-gcp":
		case "gcp-pick":
		case "gcp-not-connected":
			return [CostMessage.ClickedAddSource(), CostMessage.ClickedAddGcp()]
		case "gcp-filled":
		case "gcp-refused":
			return [
				CostMessage.ClickedAddSource(),
				CostMessage.ClickedAddGcp(),
				CostMessage.GotGcpTableDraftMessage({
					message: Field.Message.ChangedValue({
						value: state === "gcp-refused" ? "acme-billing.billing_export.costs" : LAB_GCP_TABLE,
					}),
				}),
				...(state === "gcp-refused" ? [CostMessage.SubmittedGcpExport()] : []),
			]
		case "link-service":
			return [
				CostMessage.ClickedLinkRow({
					target: { match: "resource", value: "example-site", label: "example-site", link: null },
				}),
				CostMessage.GotLinkDialogMessage({
					message: LinkDialog.Message.GotServiceMessage({
						message: Combobox.Message.ChangedInput({ value: "marketing-site" }),
					}),
				}),
			]
		case "change-link":
			return [
				CostMessage.ClickedLinkRow({
					target: {
						match: "resource",
						value: "example-web",
						label: "example-web",
						link: Option.getOrNull(
							Arr.findFirst(LAB_SERVICE_LINKS, (link) => link.value === "example-web"),
						),
					},
				}),
			]
		// Without Clerk the page starts with every permission: the member states take them away.
		case "member":
		case "member-onramp":
			return [CostMessage.CompletedReadGrants({ grants: [] })]
		default:
			return []
	}
}

/** The clicks and typing that submit `secret` in `provider`'s credential form. */
const submissionOf = (provider: CredentialProvider, secret: string): ReadonlyArray<CostMessage> => [
	CostMessage.ClickedAddSource(),
	CostMessage.PickedProvider({ provider }),
	CostMessage.GotCredentialDraftMessage({ message: Field.Message.ChangedValue({ value: secret }) }),
	CostMessage.SubmittedCredential(),
]

/** The click on Remove in the row of the lab's source of `provider`. */
const removalOf = (
	provider: CredentialProvider | "github" | "vercel" | "planetscale",
): ReadonlyArray<CostMessage> =>
	Arr.map(
		Arr.filter(LAB_SOURCES.synced.sources, (source) => source.provider === provider),
		(source) => CostMessage.ClickedRemoveSource({ sourceId: source.id }),
	)

const refusedBilling = {
	...toLoadFailure("refused"),
	code: Cost.GITHUB_PERMISSION_MISSING_CODE,
	message:
		"GitHub has not granted Maple access to billing yet. Accept the new permission in the organization's GitHub App settings.",
}

const refusedVercel = {
	...toLoadFailure("refused"),
	message:
		"This Vercel token's role cannot read the team's billing. Use a token from an Owner, Member, Developer, Security, Billing or Enterprise Viewer role.",
}

/** The read of the org's GitHub installations did not come back. */
const unreadInstallations = {
	...toLoadFailure("unread"),
	message: "Maple could not read your GitHub organizations.",
}

const refusedKey = {
	...toLoadFailure("refused"),
	message:
		"This is a regular API key. Reading spend needs a management key, which you create under Settings, Management keys in OpenRouter.",
}

const refusedToken = {
	...toLoadFailure("refused"),
	message: "This token can read 3 accounts. Create one limited to a single account.",
}

const tooBroadToken = {
	...toLoadFailure("refused"),
	message:
		"This token can do more than read billing: it can also read account members and Workers scripts. Create one with only the Billing: Read permission.",
}

const noSpendKey = {
	...toLoadFailure("refused"),
	message:
		"This OpenAI organization has no API spend in the last 180 days, so there is nothing to read yet.",
}

const morphRefusedKey = {
	...toLoadFailure("refused"),
	message: "Morph rejected this key. Create one at morphllm.com/dashboard/api-keys.",
}

/** The days a preset spans, for the fixture's window; a custom range reads as the default. */
const DAYS = new Map([
	["1w", 7],
	["2w", 14],
	["30d", 30],
	["3mo", 90],
	["6mo", 180],
	["12mo", 365],
])
const daysOf = (search: Search): number => DAYS.get(search.timePreset ?? Cost.DEFAULT_PRESET) ?? 30

const sourcesFor = (state: LabState) =>
	startsEmpty(state)
		? LAB_SOURCES.none
		: state === "pending"
			? LAB_SOURCES.pending
			: state === "sources"
				? LAB_SOURCES.mixed
				: LAB_SOURCES.synced

/** PlanetScale took the stored grant's word for its scopes, then refused the invoice read. */
const refusedInvoices = {
	...toLoadFailure("refused"),
	code: PLANETSCALE_COST_RECONNECT_CODE,
	message: "Reconnect PlanetScale to grant Maple access to invoices.",
}

/** The org's PlanetScale connection as the state has it, and whether the page's sources hold its organization. */
const planetScaleStatusOf = (world: World): PlanetScaleCostStatus =>
	new PlanetScaleCostStatus(
		world.state === "planetscale-not-connected"
			? { organization: null, invoiceAccess: false, added: false }
			: {
					organization: LAB_PLANETSCALE_ORGANIZATION,
					invoiceAccess: world.state !== "planetscale-reconnect",
					added: Arr.some(
						labSourcesWith(sourcesFor(world.state), world).sources,
						(source) => source.provider === "planetscale",
					),
				},
	)

/** The org's Vercel connection as the state has it, and whether the page's sources hold its team. */
const vercelStatusOf = (world: World): VercelCostStatus =>
	new VercelCostStatus({
		team: world.state === "vercel-not-connected" ? null : LAB_VERCEL_TEAM,
		authFailed: false,
		added: Arr.some(
			labSourcesWith(sourcesFor(world.state), world).sources,
			(source) => source.provider === "vercel",
		),
	})

const failure = toLoadFailure("The warehouse did not answer in time")

const argsOf = <A, I>(input: Schema.Codec<A, I>) =>
	Schema.decodeUnknownOption(Schema.Struct({ key: Schema.String, input }))
/** A detailed export table, as BigQuery's console copies its id. */
const LAB_GCP_TABLE = "acme-billing.billing_export.gcp_billing_export_resource_v1_01A2B3_C4D5E6_F7A8B9"

const labGcpConnector = (
	scopeId: string,
	number: string,
	metricsEnabled = true,
): (typeof GcpCostStatus.Encoded)["connectors"][number] => ({
	id: `0${number}8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8`,
	scopeType: "project",
	scopeId,
	projectId: scopeId,
	metricsEnabled,
	readerEmail: `maple-0${number}8f2b3c4d5e4f708192a3b4@${scopeId}.iam.gserviceaccount.com`,
})

/** The org's GCP connections as the state has them: none, one, or several to pick from. */
const gcpStatusOf = (state: LabState): GcpCostStatus =>
	Schema.decodeSync(GcpCostStatus)({
		connectors:
			state === "gcp-not-connected"
				? []
				: state === "gcp-pick"
					? [
							labGcpConnector("acme-prod", "1"),
							labGcpConnector("acme-staging", "2", false),
							labGcpConnector("acme-data", "3"),
						]
					: [labGcpConnector("acme-prod", "1")],
		exports: [],
	})

const keyArgs = Schema.decodeUnknownOption(Schema.Struct({ key: Schema.String }))
const windowArgs = argsOf(WindowInput)
const timeseriesArgs = argsOf(TimeseriesInput)
const breakdownArgs = argsOf(BreakdownInput)
const installationArgs = Schema.decodeUnknownOption(Schema.Struct({ installationId: VcsInstallationId }))
const readArgs = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Number }))
const facetsArgs = argsOf(FacetsInput)
const linkArgs = Schema.decodeUnknownOption(
	Schema.Struct({ match: CostLinkMatch, value: Schema.String, serviceName: Schema.String }),
)
/** The services the lab's traces name, as the link dialog suggests them. */
const LAB_TRACED_SERVICES = [
	"checkout-api",
	"docs",
	"edge-gateway",
	"marketing-site",
	"orders-api",
	"storefront",
	"support-agent",
]
const removeArgs = Schema.decodeUnknownOption(Schema.Struct({ id: CostServiceLinkId }))
/** A new link's id, one no link the reader holds has: one past the highest the lab gave out. */
const NEW_LINK_PREFIX = "0190f2b3-0000-4000-8001-"
const newLabLinkId = (links: ReadonlyArray<CostServiceLink>) => {
	const given = Arr.filterMap(links, (link) =>
		Str.startsWith(NEW_LINK_PREFIX)(link.id)
			? Result.succeed(Number(Str.slice(NEW_LINK_PREFIX.length)(link.id)))
			: Result.failVoid,
	)
	const next = Arr.reduce(given, 0, (highest, n) => Math.max(highest, n)) + 1
	return Schema.decodeSync(CostServiceLinkId)(`${NEW_LINK_PREFIX}${Str.padStart(12, "0")(String(next))}`)
}

/** A read's answer: the fixture's, or the outage in the `error` state. */
const settled = <A>(state: LabState, value: () => A): Result.Result<A, typeof failure> =>
	state === "error" ? Result.fail(failure) : Result.succeed(value())

/** A read the page asked for, answered from the fixture the way the API would. */
const answerOf = (world: World, search: Search, command: CostCommand): Option.Option<CostMessage> => {
	const { state } = world
	if (command.name === ResolveWindow.name)
		return Option.some(
			CostMessage.CompletedResolveWindow({
				window: { startTime: `${LAB_TODAY} 00:00:00`, endTime: `${LAB_TODAY} 14:30:00` },
				nowMs: LAB_NOW_MS,
				mode: "Load",
			}),
		)
	if (state === "loading") return Option.none()
	const days = daysOf(search)
	// An empty window: the sources have synced, and nothing matches.
	const filtersOf = (filters: WindowInput["filters"]) =>
		state === "empty-window" ? { account: ["000000000000"] } : filters
	// A removed source's cost is not read any more, under any filter.
	const without = labRemovedProviders(world)
	const links = world.links ?? LAB_SERVICE_LINKS
	switch (command.name) {
		case FetchCostSources.name:
			return Option.map(keyArgs(command.args), ({ key }) =>
				CostMessage.CompletedLoadSources({
					key,
					result: Result.succeed(labSourcesWith(sourcesFor(state), world)),
				}),
			)
		case FetchCostTotals.name:
			return Option.map(windowArgs(command.args), ({ key, input }) =>
				CostMessage.CompletedLoadTotals({
					key,
					result: settled(state, () =>
						labTotals({ days, filters: filtersOf(input.filters), without, links }),
					),
				}),
			)
		case FetchCostTimeseries.name:
			return Option.map(timeseriesArgs(command.args), ({ key, input }) =>
				CostMessage.CompletedLoadTimeseries({
					key,
					result: settled(state, () =>
						labTimeseries({
							days,
							filters: filtersOf(input.filters),
							without,
							links,
							groupBy: input.groupBy,
							limit: input.limit,
						}),
					),
				}),
			)
		case FetchCostBreakdown.name:
			return Option.map(breakdownArgs(command.args), ({ key, input }) =>
				CostMessage.CompletedLoadBreakdown({
					key,
					result: settled(state, () =>
						labBreakdown({
							days,
							filters: filtersOf(input.filters),
							without,
							links,
							groupBy: input.groupBy,
							sortBy: input.sortBy,
						}),
					),
				}),
			)
		case FetchCostFacets.name:
			return Option.map(facetsArgs(command.args), ({ key, input }) =>
				CostMessage.CompletedLoadFacets({
					key,
					result: settled(state, () =>
						perDimension(
							(groupBy) =>
								labBreakdown({
									days,
									filters: filtersOf(input.filters[groupBy]),
									without,
									links,
									groupBy,
									sortBy: "cost",
								}).rows,
						),
					),
				}),
			)
		case FetchCostServiceLinks.name:
			return Option.some(
				CostMessage.CompletedLoadServiceLinks({
					result: Result.succeed({ links }),
				}),
			)
		case "FetchCostLinkServiceNames":
			return Option.some(
				CostMessage.GotLinkDialogMessage({
					message: LinkDialog.Message.CompletedFetchServices({
						result: Result.succeed(LAB_TRACED_SERVICES),
					}),
				}),
			)
		case LinkDialog.PutCostServiceLink.name:
			return Option.map(linkArgs(command.args), (args) =>
				CostMessage.GotLinkDialogMessage({
					message: LinkDialog.Message.CompletedSave({
						result: Result.succeed({
							...args,
							// Linking a value again moves its link, which keeps its id.
							id: Option.getOrElse(
								Option.map(
									Arr.findFirst(
										links,
										(link) => link.match === args.match && link.value === args.value,
									),
									(link) => link.id,
								),
								() => newLabLinkId(links),
							),
							updatedAt: LAB_NOW_MS,
						}),
					}),
				}),
			)
		case LinkDialog.RemoveCostServiceLink.name:
			return Option.some(
				CostMessage.GotLinkDialogMessage({
					message: LinkDialog.Message.CompletedRemove({ result: Result.succeed(undefined) }),
				}),
			)
		case ReadCostGrants.name:
			return Option.some(
				CostMessage.CompletedReadGrants({
					grants: state === "member" || state === "member-onramp" ? [] : Policy.allPermissions,
				}),
			)
		case SaveOpenRouterCostKey.name:
			return Option.some(
				CostMessage.CompletedSaveCredential({
					provider: "openrouter",
					result: state === "key-refused" ? Result.fail(refusedKey) : Result.succeed(undefined),
				}),
			)
		case SaveCloudflareCostToken.name:
			return Option.some(
				CostMessage.CompletedSaveCredential({
					provider: "cloudflare",
					result:
						state === "token-refused"
							? Result.fail(refusedToken)
							: state === "token-too-broad"
								? Result.fail(tooBroadToken)
								: Result.succeed(undefined),
				}),
			)
		case SaveAnthropicCostKey.name:
			return Option.some(
				CostMessage.CompletedSaveCredential({
					provider: "anthropic",
					result: Result.succeed(undefined),
				}),
			)
		case SaveOpenAiCostKey.name:
			return Option.some(
				CostMessage.CompletedSaveCredential({
					provider: "openai",
					result: state === "openai-no-spend" ? Result.fail(noSpendKey) : Result.succeed(undefined),
				}),
			)
		case SaveMorphCostKey.name:
			return Option.some(
				CostMessage.CompletedSaveCredential({
					provider: "morph",
					result:
						state === "morph-refused" ? Result.fail(morphRefusedKey) : Result.succeed(undefined),
				}),
			)
		case FeatureRequest.SendFeatureRequest.name:
			return Option.some(
				CostMessage.GotRequestMessage({
					message: FeatureRequest.Message.CompletedSend({ result: Result.succeed(undefined) }),
				}),
			)
		case RemoveAnthropicCostKey.name:
			return Option.some(removedAnswer("anthropic"))
		case RemoveOpenAiCostKey.name:
			return Option.some(removedAnswer("openai"))
		case RemoveMorphCostKey.name:
			return Option.some(removedAnswer("morph"))
		case RemoveOpenRouterCostKey.name:
			return Option.some(removedAnswer("openrouter"))
		case RemoveCloudflareCostToken.name:
			return Option.some(removedAnswer("cloudflare"))
		case FetchGithubCostInstallations.name:
			// The read that never answers leaves the step on its loading line.
			if (state === "github-reading") return Option.none()
			return Option.map(readArgs(command.args), ({ request }) =>
				CostMessage.CompletedLoadGithubInstallations({
					request,
					result:
						state === "github-unread"
							? Result.fail(unreadInstallations)
							: Result.succeed(
									state === "github-none"
										? new GithubCostInstallations({ installations: [] })
										: labGithubInstallations(labSourcesWith(sourcesFor(state), world)),
								),
				}),
			)
		case AddGithubCostSource.name:
			return Option.map(installationArgs(command.args), ({ installationId }) =>
				CostMessage.CompletedAddGithubSource({
					installationId,
					result:
						state === "github-refused"
							? Result.fail(refusedBilling)
							: Result.succeed(
									new GithubCostSourceAdded({
										accountLogin: labGithubLogin(installationId),
									}),
								),
				}),
			)
		case RemoveGithubCostSource.name:
			return Option.some(
				CostMessage.CompletedRemoveGithubSource({
					result: Result.succeed(new GithubCostSourceRemoved({ removed: true })),
				}),
			)
		case FetchVercelCostStatus.name:
			return Option.map(keyArgs(command.args), ({ key }) =>
				CostMessage.CompletedLoadVercelStatus({ key, result: Result.succeed(vercelStatusOf(world)) }),
			)
		case AddVercelCostSource.name:
			return Option.some(
				CostMessage.CompletedAddVercel({
					result:
						state === "vercel-refused"
							? Result.fail(refusedVercel)
							: Result.succeed(new VercelCostSourceAdded({ team: LAB_VERCEL_TEAM })),
				}),
			)
		case FetchPlanetScaleCostStatus.name:
			return Option.map(keyArgs(command.args), ({ key }) =>
				CostMessage.CompletedLoadPlanetScaleStatus({
					key,
					result: Result.succeed(planetScaleStatusOf(world)),
				}),
			)
		case AddPlanetScaleCostSource.name:
			return Option.some(
				CostMessage.CompletedAddPlanetScale({
					result:
						state === "planetscale-refused"
							? Result.fail(refusedInvoices)
							: Result.succeed(
									new PlanetScaleCostSourceAdded({
										organization: LAB_PLANETSCALE_ORGANIZATION,
									}),
								),
				}),
			)
		case RemovePlanetScaleCostSource.name:
			return Option.some(
				CostMessage.CompletedRemovePlanetScale({
					result: Result.succeed(new PlanetScaleCostSourceRemoved({ removed: true })),
				}),
			)
		case FetchGcpCostStatus.name:
			return Option.map(keyArgs(command.args), ({ key }) =>
				CostMessage.CompletedLoadGcpStatus({ key, result: Result.succeed(gcpStatusOf(state)) }),
			)
		case AddGcpCostSource.name:
			return Option.some(
				CostMessage.CompletedAddGcp({
					result: Result.fail({
						...toLoadFailure("refused"),
						message:
							"That is not a Cloud Billing export table. Copy its id from BigQuery: project.dataset.gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX.",
					}),
				}),
			)
		case RemoveVercelCostSource.name:
			return Option.some(
				CostMessage.CompletedRemoveVercel({
					result: Result.succeed(new VercelCostSourceRemoved({ removed: true })),
				}),
			)
		default:
			return Option.none()
	}
}

const removedAnswer = (provider: CredentialProvider) =>
	CostMessage.CompletedRemoveCredential({ provider, result: Result.succeed(undefined) })

/** `changes` alone, without whatever else the value carries. */
const changesOf = ({
	credentials,
	github,
	vercel,
	planetScale,
	links,
}: LabSourceChanges): LabSourceChanges => ({
	credentials,
	github,
	vercel,
	planetScale,
	...(links === undefined ? undefined : { links }),
})

type Step = Readonly<{ model: CostModel; commands: ReadonlyArray<CostCommand> }>
type Settled = Step & LabSourceChanges

type Answered = Readonly<{ command: CostCommand; answer: CostMessage }>

/** A successful add puts a source in what the lab answers with next, a removal takes it out. */
const changesAfter = (changes: LabSourceChanges, answered: ReadonlyArray<Answered>): LabSourceChanges =>
	Arr.reduce(answered, changes, (current, { command, answer }): LabSourceChanges => {
		const withGithub = (installationId: string, isSource: boolean): LabSourceChanges => ({
			...current,
			github: { ...current.github, [installationId]: isSource },
		})
		const withCredential = (provider: CredentialProvider, isSource: boolean): LabSourceChanges => ({
			...current,
			credentials: {
				...current.credentials,
				[provider]: credentialChangeAfter(current.credentials[provider], isSource),
			},
		})
		switch (answer._tag) {
			case "CompletedSaveCredential":
				return Result.isSuccess(answer.result) ? withCredential(answer.provider, true) : current
			case "CompletedRemoveCredential":
				return Result.isSuccess(answer.result) ? withCredential(answer.provider, false) : current
			case "CompletedAddGithubSource":
				return Result.isSuccess(answer.result) ? withGithub(answer.installationId, true) : current
			// The answer does not name the installation: the removal that was asked for does.
			case "CompletedRemoveGithubSource":
				return Option.match(installationArgs(command.args), {
					onNone: () => current,
					onSome: ({ installationId }) =>
						Result.isSuccess(answer.result) ? withGithub(installationId, false) : current,
				})
			case "CompletedAddVercel":
				return Result.isSuccess(answer.result) ? { ...current, vercel: true } : current
			case "CompletedRemoveVercel":
				return Result.isSuccess(answer.result) ? { ...current, vercel: false } : current
			case "CompletedAddPlanetScale":
				return Result.isSuccess(answer.result) ? { ...current, planetScale: true } : current
			case "CompletedRemovePlanetScale":
				return Result.isSuccess(answer.result) ? { ...current, planetScale: false } : current
			// A saved link replaces the one on its value; a removal takes out the one asked for.
			case "GotLinkDialogMessage": {
				const inner = answer.message
				if (inner._tag === "CompletedSave" && Result.isSuccess(inner.result)) {
					const saved = inner.result.success
					return {
						...current,
						links: [
							...Arr.filter(
								current.links ?? LAB_SERVICE_LINKS,
								(link) => !(link.match === saved.match && link.value === saved.value),
							),
							saved,
						],
					}
				}
				if (inner._tag === "CompletedRemove" && Result.isSuccess(inner.result)) {
					return Option.match(removeArgs(command.args), {
						onNone: () => current,
						onSome: ({ id }) => ({
							...current,
							links: Arr.filter(current.links ?? LAB_SERVICE_LINKS, (link) => link.id !== id),
						}),
					})
				}
				return current
			}
			default:
				return current
		}
	})

/**
 * Runs the page's reads against the fixture until none is left: an answer can ask for more (the
 * sources' answer asks for the window's reads). Kit commands are kept for the runtime.
 */
const settle = (world: World, step: Step): Settled => {
	const answered = Arr.flatMap(step.commands, (command) =>
		Option.toArray(
			Option.map(answerOf(world, step.model.search, command), (answer) => ({ command, answer })),
		),
	)
	const answers = Arr.map(answered, ({ answer }) => answer)
	const kept = keepLocal(step.commands)
	if (answers.length === 0) {
		return { model: step.model, commands: kept, ...changesOf(world) }
	}
	const next = Arr.reduce(
		answers,
		{ model: step.model, commands: Arr.empty<CostCommand>() },
		(acc, message) => {
			const result = Cost.update(acc.model, message, LAB_CONTEXT)
			return { model: result.model, commands: [...acc.commands, ...(result.commands ?? [])] }
		},
	)
	const rest = settle({ ...world, ...changesAfter(world, answered) }, next)
	return { ...rest, commands: [...kept, ...rest.commands] }
}

const lift = (commands: ReadonlyArray<CostCommand>) =>
	Command.mapMessages(commands, (message) => Message.GotCostMessage({ message }))

/** The search a page navigation lands on, read off its URL. */
const searchOfUrl = (url: string): Search =>
	Option.match(fromString(`https://lab.local${url}`), {
		onNone: (): Search => ({}),
		onSome: (parsed) => {
			const route = urlToAppRoute(parsed)
			return route._tag === "Cost" ? route.search : {}
		},
	})

export const init = (flags: Flags): Return => {
	const entered = Cost.init({ search: searchFor(flags.state) }, LAB_CONTEXT)
	const world: World = {
		state: flags.state,
		credentials: {},
		github: {},
		vercel: null,
		planetScale: null,
		links: LAB_SERVICE_LINKS,
	}
	const loaded = settle(world, { model: entered.model, commands: entered.commands ?? [] })
	const ready = Arr.reduce(openingOf(flags.state), loaded, (step, message) => {
		const next = Cost.update(step.model, message, LAB_CONTEXT)
		const settled = settle(
			{ ...world, ...changesOf(step) },
			{ model: next.model, commands: next.commands ?? [] },
		)
		return { ...settled, commands: [...step.commands, ...settled.commands] }
	})
	return {
		model: { state: flags.state, ...changesOf(ready), cost: ready.model },
		commands: lift(ready.commands),
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotCostMessage: ({ message: child }) => {
			const step = Cost.update(model.cost, child, LAB_CONTEXT)
			const out = step.outMessage
			const moved =
				out?._tag === "RequestedNavigation"
					? Cost.routeChanged(step.model, { search: searchOfUrl(out.url) }, LAB_CONTEXT)
					: { model: step.model }
			const ready = settle(
				{ state: model.state, ...changesOf(model) },
				{ model: moved.model, commands: [...(step.commands ?? []), ...(moved.commands ?? [])] },
			)
			return {
				model: { ...model, ...changesOf(ready), cost: ready.model },
				commands: lift(ready.commands),
			}
		},
	})

export const breadcrumbs = [{ label: "Lab", href: "/lab" }, { label: "Cloud cost" }] as const

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "cost-lab",
		model: model.cost,
		view: costView,
		viewInputs: { context: LAB_CONTEXT },
		toParentMessage: (message) => Message.GotCostMessage({ message }),
	})
