import { DashboardWidgetSchema } from "@maple/domain/http"
import type { AiCardGate } from "@maple/domain/billing"
import type { OrgId } from "@maple/domain"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { Array, Option, Schema, Stream, Record as Rec } from "effect"
import { Command, Submodel, Subscription, type Update } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import type { IntegrationFlags } from "../data/infra-surfaces"
import type { Resources } from "../platform/resources"
import type { AppRoute, RouteTag } from "../route"
import type { BreadcrumbEntry } from "../native/breadcrumb"
import type { NavAudience, NavSurface } from "../native/root/shell/nav"
import type { PageSourceRef } from "../native/root/shell/source-link"
import { ToastType } from "@maple/views/ui/toast"

/** The page contract: every routed page is a Submodel registered once in `registry.ts`. See docs/foldkit-decisions/s8-pages.md. */

/** Root-owned state every page reads; never copied into a page Model. */
export interface PageContext {
	readonly orgId: OrgId
	/** The org-global namespace pin, applied to queries before keying. */
	readonly pinnedNamespace: string | null
	readonly timeZone: string
	/** The infra surfaces as the shell reads them; absent off the shell (a public page). */
	readonly infra?: ShellInfraSurfaces
	/** Who the shell is drawn for, from the same Clerk role; absent means an operator. */
	readonly audience?: NavAudience
	/** The org is in the `profiling` rollout, so a service page shows its Profiles tab; absent means it is not. */
	readonly hasProfiling?: boolean
	/** The org is in the `securityPosture` rollout: All findings, due dates, tickets, repository scans, Compliance. */
	readonly hasSecurityPosture?: boolean
	/** The org is in the `llmEvals` rollout, so Agent sessions shows its Evals tab and session scores; absent means it is not. */
	readonly hasLlmEvals?: boolean
	/** Maple AI waits on billing (`getAiCardGate`): its entry points ask for a card; absent means it runs. */
	readonly aiCardGate?: AiCardGate
}

/** The sidebar's last-hour presence probe (`null` until it answers) and the integration statuses. */
export interface ShellInfraSurfaces {
	readonly presence: ReadonlyArray<InfraSurfaceLiteral> | null
	/** The probe failed: `presence` stays `null` for good, so readers stop waiting on it. */
	readonly isPresenceFailed: boolean
	readonly integrations: IntegrationFlags
	/** The org's surfaces as of its last visit, until the live answer is complete. */
	readonly remembered: ReadonlyArray<NavSurface> | undefined
}

export interface PageViewInputs {
	readonly context: PageContext
	/** Below `md`, for the few layouts that branch on it (the trace detail split). */
	readonly isMobile?: boolean
	/** Below `sm`, likewise (the analytics chart's narrow margin). */
	readonly isBelowSm?: boolean
	/** Below `lg`, likewise (the templates panel becomes a sheet). */
	readonly isBelowLg?: boolean
	/** Below `lg`, the page rail whose sheet the shell holds open, if any (native pages draw it). */
	readonly openRail?: RailSheetSide | null
}

/** A page rail as a sheet below `lg`: the filter rail (left) or the context rail (right). */
export type RailSheetSide = "filters" | "right"

/** The inputs a page's view gets, the media flags defaulted to `false`. */
const withViewDefaults = (inputs: PageViewInputs): PageViewInputs => ({
	context: inputs.context,
	isMobile: inputs.isMobile ?? false,
	isBelowSm: inputs.isBelowSm ?? false,
	isBelowLg: inputs.isBelowLg ?? false,
	openRail: inputs.openRail ?? null,
})

/** What a page's Subscriptions see: its own Model plus the context. */
export interface PageSubscriptionInput<Model> {
	readonly model: Model
	readonly context: PageContext
}

/**
 * A toast action the root runs itself, so it outlives the page that raised it: a reconnect, or
 * a dashboard's Undo (the user may have left the board inside the toast's 6 s).
 */
export const RootToastAction = Schema.Union([
	Schema.TaggedStruct("ReconnectOrgCollections", {}),
	Schema.TaggedStruct("RestoreDashboardWidgets", {
		orgId: Schema.String,
		dashboardId: Schema.String,
		widgets: Schema.Array(DashboardWidgetSchema),
	}),
])
export type RootToastAction = typeof RootToastAction.Type

/** A toast raised with a navigation or refresh; no timeout means the toast's default, no `rootAction` no button. */
export const NavigationToast = Schema.Struct({
	type: ToastType,
	title: Schema.String,
	description: Schema.String,
	timeoutMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	rootAction: Schema.optionalKey(Schema.Struct({ label: Schema.String, action: RootToastAction })),
})

/** Facts a page reports to the root; the root owns the URL. */
export const PageOutMessage = defineMessageUnion({
	/** The root pushes (or replaces) the URL, which re-enters the route. */
	RequestedNavigation: {
		url: Schema.String,
		isReplace: Schema.Boolean,
		/** A toast raised with the navigation. */
		toast: Schema.optionalKey(NavigationToast),
		/** A second toast after the first (a Perses import's "Imported with N warnings"). */
		followUpToast: Schema.optionalKey(NavigationToast),
		/** A confirmed checkout's URL cleanup: the root re-reads the app's customer too. */
		refreshesCustomer: Schema.optionalKey(Schema.Boolean),
	},
	/** The org-global namespace pin (the shell's org menu owns it): set, or cleared with `None`. */
	RequestedNamespacePin: { maybeNamespace: Schema.Option(Schema.String) },
	/**
	 * The sidebar's presence probe and integration statuses. The shell owns those reads; below `md`
	 * its sidebar is unmounted, so the page is what asks for them.
	 */
	RequestedInfraSurfaces: {},
	/**
	 * A native page's rail sheet asked to close (its close button, Escape, the backdrop): the shell
	 * holds which rail sheet is open, as it does for the sheets it draws itself.
	 */
	RequestedRailSheetClose: {},
	/** Recreate the org's synced collections. */
	RequestedReconnectOrgCollections: {},
	/** A billing change in a page: the root re-reads the app's customer (plan gate, quota banners). */
	RequestedCustomerRefresh: { toast: Schema.optionalKey(NavigationToast) },
	/**
	 * The root shows it. `action` is the page's own Message for the action button; the root sends
	 * it back to the page that is open when it is clicked.
	 */
	RequestedToast: {
		...NavigationToast.fields,
		/** Wins over `rootAction` when both are set. */
		action: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ label: Schema.String, message: Schema.Unknown })),
		),
	},
})
export type PageOutMessage = typeof PageOutMessage.Type

export type PageReturn<Model, Message> = Update.ReturnWithOutMessage<
	Model,
	Message,
	PageOutMessage,
	Resources
>

/** A `preload`: the named fetch Commands of a step the page would take anyway (its `init`, a window load). */
export const pickCommands = <Model, Message>(
	result: PageReturn<Model, Message>,
	names: ReadonlyArray<string>,
): ReadonlyArray<Command.Command<Message, never, Resources>> =>
	Array.filter(result.commands ?? [], (command) => names.includes(command.name))

type RouteOf<Tags extends RouteTag> = Extract<AppRoute, { readonly _tag: Tags }>

export interface PageSpec<Tags extends RouteTag, Model, Message> {
	readonly routes: ReadonlyArray<Tags>
	/** The instance survives a navigation while this stays equal (default: the route tag). */
	readonly key?: (route: RouteOf<Tags>) => string
	readonly init: (route: RouteOf<Tags>, context: PageContext) => PageReturn<Model, Message>
	/**
	 * The requests warmed on link intent: the same fetch Commands
	 * `init` goes on to send, keyed alike, so the root seeds them into the new instance (s8 "Preload").
	 */
	readonly preload?: (
		route: RouteOf<Tags>,
		context: PageContext,
		nowMs: number,
	) => ReadonlyArray<Command.Command<Message, never, Resources>>
	readonly update: (model: Model, message: Message, context: PageContext) => PageReturn<Model, Message>
	/** Same instance, new route: the search params changed (filters, window). */
	readonly routeChanged?: (
		model: Model,
		route: RouteOf<Tags>,
		context: PageContext,
	) => PageReturn<Model, Message>
	/**
	 * Makes a page revivable: coming back restores the instance it left, last data on screen. Resets
	 * what was in flight when it was parked and re-resolves its window the way entry does.
	 */
	readonly revive?: (model: Model, route: RouteOf<Tags>, context: PageContext) => PageReturn<Model, Message>
	/** The namespace pin or time zone changed (an org change builds a new instance). */
	readonly contextChanged?: (model: Model, context: PageContext) => PageReturn<Model, Message>
	/** Every integration status answered, after the page may have entered without them. */
	readonly infraSurfacesSettled?: (model: Model, context: PageContext) => PageReturn<Model, Message>
	readonly view: Submodel.View<Model, Message, PageViewInputs>
	readonly subscriptions?: Subscription.Subscriptions<PageSubscriptionInput<Model>, Message, Resources>
	readonly breadcrumbs: (model: Model) => ReadonlyArray<BreadcrumbEntry>
	/**
	 * Where the page's data comes from: the top bar links to that source. `null` until the page
	 * knows (a host's `src_` id arrives with its summary).
	 */
	readonly source?: (model: Model) => PageSourceRef | null
	/** The page's own controls after the shell's top-bar buttons. */
	readonly topbarActions?: Submodel.View<Model, Message, PageViewInputs>
	/**
	 * While this holds, a link or Back that leaves the page asks first. The root
	 * keeps the page and hands it `blockedNavigation` with where the user was going.
	 */
	readonly isBlockingNavigation?: (model: Model) => boolean
	readonly blockedNavigation?: (
		model: Model,
		url: string,
		context: PageContext,
	) => PageReturn<Model, Message>
}

/** Preload Commands' Messages are stamped for no instance: the root drops them (their answer is cached). */
export const PRELOAD_INSTANCE = -1

export interface PageSlotBase {
	readonly _tag: string
	readonly key: string
	readonly orgId: string
	/** Bumped by the root on every instance build: A -> B -> A is a second instance of A. */
	readonly instance: number
}
/** A page Message stamped with the instance (slot key, org and build number) it was produced for. */
export interface PageMessageBase {
	readonly _tag: string
	readonly key: string
	readonly orgId: string
	readonly instance: number
}
/** The root as page Subscriptions see it. */
export interface PageHost {
	readonly page: PageSlotBase | null
	readonly context: PageContext | null
}

export interface PageStep<Slot, Wrapped> {
	readonly slot: Slot
	readonly commands: ReadonlyArray<Command.Command<Wrapped, never, Resources>>
	readonly outMessage: Option.Option<PageOutMessage>
}

/**
 * The page lives in the root Model as `{ _tag: id, key, orgId, model }`, its Messages as
 * `{ _tag: id, key, orgId, message }`: an older instance's late Messages are dropped centrally.
 */
export const definePage = <
	const Id extends string,
	Tags extends RouteTag,
	ModelSchema extends Schema.Top,
	MessageSchema extends Schema.Top,
>(
	id: Id,
	schemas: { readonly Model: ModelSchema; readonly Message: MessageSchema },
	spec: PageSpec<Tags, ModelSchema["Type"], MessageSchema["Type"]>,
) => {
	type Model = ModelSchema["Type"]
	type Message = MessageSchema["Type"]
	const Slot = Schema.TaggedStruct(id, {
		key: Schema.String,
		orgId: Schema.String,
		instance: Schema.Number,
		model: schemas.Model,
	})
	const Wrapped = Schema.TaggedStruct(id, {
		key: Schema.String,
		orgId: Schema.String,
		instance: Schema.Number,
		message: schemas.Message,
	})
	type SlotType = {
		readonly _tag: Id
		readonly key: string
		readonly orgId: string
		readonly instance: number
		readonly model: Model
	}
	type WrappedType = {
		readonly _tag: Id
		readonly key: string
		readonly orgId: string
		readonly instance: number
		readonly message: Message
	}

	// Ids are unique across the registry, so a matching tag is this page's slot or Message.
	const isOwnSlot = (slot: PageSlotBase): slot is SlotType => slot._tag === id
	const isOwnMessage = (message: PageMessageBase): message is WrappedType => message._tag === id
	/** The Message was produced by this very instance, not an older one of the same page. */
	const isForInstance = (slot: PageSlotBase, message: PageMessageBase) =>
		message.key === slot.key && message.orgId === slot.orgId && message.instance === slot.instance
	const ownsRoute = (route: AppRoute): route is RouteOf<Tags> =>
		Array.some(spec.routes, (tag) => tag === route._tag)
	const wrapFor =
		(key: string, orgId: string, instance: number) =>
		(message: Message): WrappedType => ({ _tag: id, key, orgId, instance, message })
	const keyOf = (route: RouteOf<Tags>) => (spec.key ? spec.key(route) : route._tag)

	const isOwnPageMessage = Schema.is(schemas.Message)
	/** A toast's action is the page's own Message; it travels wrapped, like every page Message. */
	const wrapOut =
		(wrap: (message: Message) => WrappedType) =>
		(out: PageOutMessage): PageOutMessage =>
			out._tag === "RequestedToast" &&
			out.action !== null &&
			out.action !== undefined &&
			isOwnPageMessage(out.action.message)
				? { ...out, action: { ...out.action, message: wrap(out.action.message) } }
				: out

	const step = (
		key: string,
		instance: number,
		context: PageContext,
		result: PageReturn<Model, Message>,
		/** The slot stepped; kept as is when the step changed nothing, so the root skips the render. */
		previous?: SlotType,
	): PageStep<SlotType, WrappedType> => {
		const wrap = wrapFor(key, context.orgId, instance)
		const isUnchanged =
			previous !== undefined &&
			previous.model === result.model &&
			previous.key === key &&
			previous.orgId === context.orgId &&
			previous.instance === instance
		return {
			slot: isUnchanged
				? previous
				: { _tag: id, key, orgId: context.orgId, instance, model: result.model },
			commands: Command.mapMessages(result.commands ?? [], wrap),
			outMessage: Option.map(Option.fromNullishOr(result.outMessage), wrapOut(wrap)),
		}
	}

	/**
	 * Each Subscription restarts per instance and stamps its Messages with that instance's key and
	 * org, so a Message queued by an older instance's stream is dropped like a late Command result.
	 */
	type PageSubscriptionEntry = Subscription.Subscription<
		PageSubscriptionInput<ModelSchema["Type"]>,
		MessageSchema["Type"],
		unknown,
		Resources
	>
	const stamped = Subscription.make<PageHost, WrappedType, Resources>()((entry) =>
		Rec.fromEntries(
			// foldkit erases each entry's dependencies to `any`; `unknown` keeps them opaque here.
			Array.map(
				Rec.toEntries(spec.subscriptions ?? {}),
				([name, inner]: readonly [string, PageSubscriptionEntry]) => [
					name,
					entry(
						{
							maybeInstance: Schema.Option(
								Schema.Struct({
									key: Schema.String,
									orgId: Schema.String,
									instance: Schema.Number,
									inner: inner.dependenciesSchema,
								}),
							),
						},
						{
							modelToDependencies: (host) => ({
								maybeInstance:
									host.page !== null && host.context !== null && isOwnSlot(host.page)
										? Option.some({
												key: host.page.key,
												orgId: host.page.orgId,
												instance: host.page.instance,
												inner: inner.modelToDependencies({
													model: host.page.model,
													context: host.context,
												}),
											})
										: Option.none(),
							}),
							dependenciesToStream: ({ maybeInstance }) =>
								Option.match(maybeInstance, {
									onNone: () => Stream.empty,
									onSome: ({ key, orgId, instance, inner: dependencies }) =>
										Stream.map(
											inner.dependenciesToStream(dependencies, () => dependencies),
											wrapFor(key, orgId, instance),
										),
								}),
						},
					),
				],
			),
		),
	)

	return {
		id,
		Slot,
		Wrapped,
		keyOf: (route: AppRoute): Option.Option<string> =>
			ownsRoute(route) ? Option.some(keyOf(route)) : Option.none(),
		init: (route: AppRoute, context: PageContext, instance: number) =>
			ownsRoute(route)
				? Option.some(step(keyOf(route), instance, context, spec.init(route, context)))
				: Option.none<PageStep<SlotType, WrappedType>>(),
		/** The route's preload Commands, wrapped; `None` when the page has none or does not own the route. */
		preload: (route: AppRoute, context: PageContext, nowMs: number) =>
			ownsRoute(route) && spec.preload
				? Option.some(
						Command.mapMessages(
							spec.preload(route, context, nowMs),
							wrapFor(keyOf(route), context.orgId, PRELOAD_INSTANCE),
						),
					)
				: Option.none<ReadonlyArray<Command.Command<WrappedType, never, Resources>>>(),
		update: (slot: PageSlotBase, message: PageMessageBase, context: PageContext) =>
			isOwnSlot(slot) && isOwnMessage(message) && isForInstance(slot, message)
				? Option.some(
						step(
							slot.key,
							slot.instance,
							context,
							spec.update(slot.model, message.message, context),
							slot,
						),
					)
				: Option.none<PageStep<SlotType, WrappedType>>(),
		routeChanged: (slot: PageSlotBase, route: AppRoute, context: PageContext) =>
			isOwnSlot(slot) && ownsRoute(route) && spec.routeChanged
				? Option.some(
						step(
							slot.key,
							slot.instance,
							context,
							spec.routeChanged(slot.model, route, context),
							slot,
						),
					)
				: Option.none<PageStep<SlotType, WrappedType>>(),
		isRevivable: spec.revive !== undefined,
		/** A parked instance of this route's page, back as `instance`; `None` if it cannot be. */
		revive: (slot: PageSlotBase, route: AppRoute, context: PageContext, instance: number) => {
			const revive = spec.revive
			if (!isOwnSlot(slot) || !ownsRoute(route) || revive === undefined)
				return Option.none<PageStep<SlotType, WrappedType>>()
			if (slot.key !== keyOf(route) || slot.orgId !== context.orgId)
				return Option.none<PageStep<SlotType, WrappedType>>()
			return Option.some(step(slot.key, instance, context, revive(slot.model, route, context)))
		},
		/** The instance holds unsaved state: leaving it, by link or by closing the tab, asks first. */
		isBlockingNavigation: (slot: PageSlotBase): boolean =>
			isOwnSlot(slot) &&
			spec.isBlockingNavigation !== undefined &&
			spec.isBlockingNavigation(slot.model),
		/** A navigation away from this instance, held: the page's confirm step, or `None` if it allows it. */
		blockedNavigation: (slot: PageSlotBase, url: string, context: PageContext) =>
			isOwnSlot(slot) &&
			spec.isBlockingNavigation !== undefined &&
			spec.blockedNavigation !== undefined &&
			spec.isBlockingNavigation(slot.model)
				? Option.some(
						step(
							slot.key,
							slot.instance,
							context,
							spec.blockedNavigation(slot.model, url, context),
							slot,
						),
					)
				: Option.none<PageStep<SlotType, WrappedType>>(),
		contextChanged: (slot: PageSlotBase, context: PageContext) =>
			isOwnSlot(slot) && spec.contextChanged
				? Option.some(
						step(
							slot.key,
							slot.instance,
							context,
							spec.contextChanged(slot.model, context),
							slot,
						),
					)
				: Option.none<PageStep<SlotType, WrappedType>>(),
		infraSurfacesSettled: (slot: PageSlotBase, context: PageContext) =>
			isOwnSlot(slot) && spec.infraSurfacesSettled
				? Option.some(
						step(
							slot.key,
							slot.instance,
							context,
							spec.infraSurfacesSettled(slot.model, context),
							slot,
						),
					)
				: Option.none<PageStep<SlotType, WrappedType>>(),
		breadcrumbs: (slot: PageSlotBase): ReadonlyArray<BreadcrumbEntry> =>
			isOwnSlot(slot) ? spec.breadcrumbs(slot.model) : [],
		/** Whether the page links to a source at all, so the root reads the sources on entry. */
		hasSource: spec.source !== undefined,
		source: (slot: PageSlotBase): PageSourceRef | null =>
			isOwnSlot(slot) && spec.source !== undefined ? spec.source(slot.model) : null,
		/** The root embeds this; it renders the page's own view under its own boundary. */
		hostView: Submodel.defineView<PageSlotBase, WrappedType, PageViewInputs>((slot, inputs, h) =>
			isOwnSlot(slot)
				? h.submodel({
						slotId: id,
						model: slot.model,
						view: spec.view,
						viewInputs: withViewDefaults(inputs),
						toParentMessage: wrapFor(slot.key, slot.orgId, slot.instance),
					})
				: null,
		),
		/** The page's top-bar actions, embedded by the shell's top bar; nothing for most pages. */
		hostTopbarActions: Submodel.defineView<PageSlotBase, WrappedType, PageViewInputs>(
			(slot, inputs, h) => {
				const actions = spec.topbarActions
				return isOwnSlot(slot) && actions !== undefined
					? h.submodel({
							slotId: `${id}:topbar`,
							model: slot.model,
							view: actions,
							viewInputs: withViewDefaults(inputs),
							toParentMessage: wrapFor(slot.key, slot.orgId, slot.instance),
						})
					: null
			},
		),
		/** Keys are prefixed with the page id: Subscription keys share one namespace. */
		subscriptions: Rec.fromEntries(
			Array.map(Rec.toEntries(stamped), ([key, entry]) => [`${id}.${key}`, entry]),
		),
	}
}
