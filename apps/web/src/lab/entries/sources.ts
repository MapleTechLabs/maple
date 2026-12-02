import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { PushSourcePlatform } from "@maple/primitives"
import { V2SourceWithSecret } from "@maple/domain/http/v2"
import { Effect, Option, Result, Schema, Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { button } from "@maple/views/ui/button"
import { AppRoute } from "../../route"
import type { PageContext } from "../../page/contract"
import { Message as DetailMessage } from "../../page/sources/detail/message"
import { Model as DetailModel } from "../../page/sources/detail/model"
import { init as detailInit, update as detailUpdate } from "../../page/sources/detail/update"
import { view as detailView } from "../../page/sources/detail/view"
import { Message as NewMessage } from "../../page/sources/new/message"
import { Model as NewModel } from "../../page/sources/new/model"
import { initPage as newInit, update as newUpdate } from "../../page/sources/new/update"
import { view as newView } from "../../page/sources/new/view"
import {
	CHECKOUT,
	encodedSource,
	SOURCE_USAGE as USAGE,
	SOURCES,
	SOURCES_NOW as NOW,
	sourceHealth as health,
} from "../../native/pages/sources/fixture-data"
import { defineShellLab } from "../shell-lab"
import { Message as IntegrationsMessage } from "../../page/integrations/message"
import { Model as IntegrationsModel } from "../../page/integrations/model"
import { update as integrationsUpdate } from "../../page/integrations/update"
import { view as integrationsView } from "../../page/integrations/view"
import {
	INTEGRATION_PAGES,
	type IntegrationLabPage,
	integrationCardModel,
	integrationFlowModel,
} from "../sources-integrations-fixture"

// `/lab/sources`: one source and the connect flow (its picker, a push source before and after Create)
// as an engineer or a member (`?page=detail|new|push|sent&role=engineer|member`,
// `&platform=kubernetes` for another push platform than Node.js),
// over fixture sources in mixed health states. The list is `/lab/sources-list` (Effect UI). Typing and toggles work; nothing is read or saved.
// `cloudflare`/`planetscale` and their `-card` pages show an integration's flow step and card.

const PAGES = ["detail", "new", "push", "sent", ...INTEGRATION_PAGES] as const
const ROLES = ["engineer", "member"] as const
type LabPage = (typeof PAGES)[number]
type LabRole = (typeof ROLES)[number]

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab_sources"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

/** What Create answers on the `sent` page: a fresh source and its one-time token. */
const created = (platform: PushSourcePlatform) =>
	Schema.decodeSync(V2SourceWithSecret)({
		...encodedSource(0, {
			platform,
			name: "checkout-api",
			last_used_at: null,
			created_at: "2026-11-06T12:00:00.000Z",
			health: health("pending", null),
		}),
		secret: "maple_src_Q7xZa91kLmN0pQrStUvWxYz0123456789abcd",
	})

const grantsOf = (role: LabRole): ReadonlyArray<Policy.Permission> =>
	role === "member" ? [] : Policy.allPermissions

/** The member opens `?tab=settings`, which lands on the overview; the engineer opens the overview. */
const detailModel = (role: LabRole): DetailModel => {
	const step = (model: DetailModel, message: DetailMessage) => detailUpdate(model, message, context).model
	const route = AppRoute.Source({
		sourceId: CHECKOUT.id,
		search: role === "member" ? { tab: "settings" } : {},
	})
	const entered = detailInit(route, context).model
	const loaded = Arr.reduce(
		[
			DetailMessage.ReadClock({ nowMs: NOW }),
			DetailMessage.CompletedFetchList({
				key: entered.list.key ?? "",
				result: Result.succeed(SOURCES),
			}),
			DetailMessage.CompletedReadGrants({ grants: grantsOf(role) }),
		],
		entered,
		step,
	)
	return step(
		loaded,
		DetailMessage.CompletedFetchUsage({ key: loaded.usage.key ?? "", result: Result.succeed(USAGE) }),
	)
}

/** The picker, a push source's form (`push`), or the same source once Create answered (`sent`). */
const isIntegrationPage = (page: LabPage): page is IntegrationLabPage =>
	Arr.some(INTEGRATION_PAGES, (candidate) => candidate === page)

const newModel = (role: LabRole, page: LabPage, platform: PushSourcePlatform): NewModel => {
	if (isIntegrationPage(page)) return integrationFlowModel(page, context, grantsOf(role))
	const search = page === "push" || page === "sent" ? { platform } : {}
	const granted = newUpdate(
		newInit(AppRoute.SourcesNew({ search }), context).model,
		NewMessage.CompletedReadGrants({ grants: grantsOf(role) }),
		context,
	).model
	return page === "sent"
		? newUpdate(
				granted,
				NewMessage.CompletedCreate({ result: Result.succeed(created(platform)) }),
				context,
			).model
		: granted
}

const Model = Schema.Struct({
	page: Schema.Literals(PAGES),
	role: Schema.Literals(ROLES),
	platform: PushSourcePlatform,
	detail: DetailModel,
	create: NewModel,
	card: IntegrationsModel,
})
type Model = typeof Model.Type

const Message = defineMessageUnion({
	ClickedPage: { page: Schema.Literals(PAGES) },
	ClickedRole: { role: Schema.Literals(ROLES) },
	// The pages' own messages update their models; their Commands (reads, navigation) are dropped.
	GotDetailMessage: { message: DetailMessage },
	GotNewMessage: { message: NewMessage },
	GotCardMessage: { message: IntegrationsMessage },
})
type Message = typeof Message.Type

const Flags = Schema.Struct({
	page: Schema.Literals(PAGES),
	role: Schema.Literals(ROLES),
	platform: PushSourcePlatform,
})
type Flags = typeof Flags.Type

const decodePage = Schema.decodeUnknownOption(Schema.Literals(PAGES))
const decodeRole = Schema.decodeUnknownOption(Schema.Literals(ROLES))
const decodePlatform = Schema.decodeUnknownOption(PushSourcePlatform)

const build = (page: LabPage, role: LabRole, platform: PushSourcePlatform): Model => ({
	page,
	role,
	platform,
	detail: detailModel(role),
	create: newModel(role, page, platform),
	card: integrationCardModel(page === "planetscale-card" ? page : "cloudflare-card", context),
})

const update = (model: Model, message: Message) =>
	Message.match(message, {
		ClickedPage: ({ page }) => ({ model: build(page, model.role, model.platform) }),
		ClickedRole: ({ role }) => ({ model: build(model.page, role, model.platform) }),
		GotDetailMessage: ({ message: inner }) => ({
			model: { ...model, detail: detailUpdate(model.detail, inner, context).model },
		}),
		GotNewMessage: ({ message: inner }) => ({
			model: { ...model, create: newUpdate(model.create, inner, context).model },
		}),
		GotCardMessage: ({ message: inner }) => ({
			model: { ...model, card: integrationsUpdate(model.card, inner, context).model },
		}),
	})

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	model.page === "cloudflare-card" || model.page === "planetscale-card"
		? h.submodel({
				slotId: "sources-lab-card",
				model: model.card,
				view: integrationsView,
				viewInputs: { context },
				toParentMessage: (message) => Message.GotCardMessage({ message }),
			})
		: model.page === "detail"
			? h.submodel({
					slotId: "sources-lab-detail",
					model: model.detail,
					view: detailView,
					viewInputs: { context },
					toParentMessage: (message) => Message.GotDetailMessage({ message }),
				})
			: h.submodel({
					slotId: "sources-lab-new",
					model: model.create,
					view: newView,
					viewInputs: { context },
					toParentMessage: (message) => Message.GotNewMessage({ message }),
				})

/** The page and role switcher, fixed at the bottom like the other shell labs'. */
const switcher = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[
			h.Class(
				"bg-background fixed bottom-3 left-1/2 z-50 flex -translate-x-1/2 gap-1 rounded-lg border p-1",
			),
		],
		[
			...Arr.map(PAGES, (page) =>
				button(
					h,
					{
						size: "xs",
						variant: model.page === page ? "secondary" : "ghost",
						attributes: [h.OnClick(Message.ClickedPage({ page }))],
					},
					[page],
				),
			),
			...Arr.map(ROLES, (role) =>
				button(
					h,
					{
						size: "xs",
						variant: model.role === role ? "secondary" : "ghost",
						attributes: [h.OnClick(Message.ClickedRole({ role }))],
					},
					[role],
				),
			),
		],
	)

export const lab = defineShellLab("Sources", {
	Model,
	Message,
	Flags,
	flags: Effect.sync(() => {
		const params = new URLSearchParams(window.location.search)
		return {
			page: Option.getOrElse(decodePage(params.get("page")), (): LabPage => "detail"),
			role: Option.getOrElse(decodeRole(params.get("role")), (): LabRole => "member"),
			platform: Option.getOrElse(
				decodePlatform(params.get("platform")),
				(): PushSourcePlatform => "nodejs",
			),
		}
	}),
	init: (flags: Flags) => ({ model: build(flags.page, flags.role, flags.platform) }),
	update,
	view,
	before: switcher,
	currentPath: "/sources",
	breadcrumbs: (model) => [
		{ label: "Sources" },
		{ label: model.page === "detail" ? CHECKOUT.name : "Connect source" },
	],
})
