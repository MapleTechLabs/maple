// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local island: a routed page written in Effect UI, mounted inside Local's Foldkit root as if
 * it were a Foldkit page. The root keeps the route, the frame and the reads it shares (signal
 * presence, the server probe); the page gets them as props (`NativePageProps`) and asks for
 * navigation and the rest through its `Outbox`. The dashboard's island (`apps/web/src/native`)
 * does more (org, revive, top bar, rails, toasts); Local needs none of it.
 */
import { BrowserHost, type Html } from "@effect/ui/html"
import {
	type Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	PubSub,
	Queue,
	Schema,
	Scope,
	Stream,
} from "effect"
import { Command, Mount, Submodel } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { PageOutMessage } from "../page/contract"
import type { PageViewInputs } from "../page/kit/inputs"
import type { Resources } from "../platform/resources"
import { NativePageProps, toNativeContext } from "./context"
import { Inbox, IslandEvent, Outbox } from "./outbox"

/** The island element's attribute holding the page's props as JSON; a change reaches `setProps`. */
const PROPS_ATTRIBUTE = "data-native-props"

/** Every native page's slot in the root: which page, and the route key it was opened on. */
export const NativeIslandModel = Schema.TaggedStruct("NativePage", {
	pageId: Schema.String,
	islandKey: Schema.String,
})
export type NativeIslandModel = typeof NativeIslandModel.Type

export const NativeIslandMessage = defineMessageUnion({
	Reported: { out: PageOutMessage },
	CapturedResources: {},
	DeliveredIslandEvent: {},
})
export type NativeIslandMessage = typeof NativeIslandMessage.Type

type ReportedMessage = ReturnType<typeof NativeIslandMessage.Reported>

/** The app's one `Resources` context, which Foldkit builds: islands share its caches and sources. */
const resources = Deferred.makeUnsafe<Context.Context<Resources>>()

const CaptureResources = Command.define("CaptureLocalNativeResources", {
	messages: [NativeIslandMessage.CapturedResources],
	execute: Effect.gen(function* () {
		const context = yield* Effect.context<Resources>()
		yield* Deferred.succeed(resources, context)
		return NativeIslandMessage.CapturedResources()
	}),
})

/** The inbox of each mounted page, by island key; a page leaves it when its island closes. */
const inboxes = new Map<string, PubSub.PubSub<IslandEvent>>()

/** Tells the mounted page `islandKey` something; dropped when no page is mounted under it. */
export const deliverToIsland = (islandKey: string, event: IslandEvent): Effect.Effect<void> =>
	Option.match(Option.fromUndefinedOr(inboxes.get(islandKey)), {
		onNone: () => Effect.void,
		onSome: (inbox) => Effect.asVoid(PubSub.publish(inbox, event)),
	})

/** Opens an inbox for `islandKey` for the scope's life. */
export const openInbox = (islandKey: string) =>
	Effect.acquireRelease(
		Effect.tap(PubSub.unbounded<IslandEvent>(), (inbox) =>
			Effect.sync(() => inboxes.set(islandKey, inbox)),
		),
		(inbox) =>
			Effect.andThen(
				Effect.sync(() => {
					if (inboxes.get(islandKey) === inbox) inboxes.delete(islandKey)
				}),
				PubSub.shutdown(inbox),
			),
	)

const DeliverToIsland = Command.define("DeliverToLocalNativePage", {
	args: { islandKey: Schema.String, event: IslandEvent },
	messages: [NativeIslandMessage.DeliveredIslandEvent],
	execute: ({ islandKey, event }) =>
		Effect.as(deliverToIsland(islandKey, event), NativeIslandMessage.DeliveredIslandEvent()),
})

/** The stale-data notice's Try again for a native page: it refetches its reads. */
export const refreshNativePage = (
	model: NativeIslandModel,
): Readonly<{
	model: NativeIslandModel
	commands: ReadonlyArray<Command.Command<NativeIslandMessage, never, Resources>>
}> => ({
	model,
	commands: [DeliverToIsland({ islandKey: model.islandKey, event: { _tag: "RequestedRefresh" } })],
})

/** What a native page component may need from the island. */
export type IslandServices = Resources | Outbox | Inbox

type NativePageComponent<Name extends string, Model, Msg, Events> = Parameters<
	typeof BrowserHost.mountEffect<Name, NativePageProps, Model, Msg, Events, IslandServices, Html.Elements>
>[0]

const encodeProps = Schema.encodeOption(Schema.fromJsonString(NativePageProps))
const decodeProps = Schema.decodeOption(Schema.fromJsonString(NativePageProps))

/** The props as the island element carries them. */
export const islandPropsJson = (inputs: PageViewInputs): string =>
	Option.getOrElse(
		encodeProps({ context: toNativeContext(inputs, inputs.lastIngestAtMs ?? null) }),
		() => "",
	)

/** Calls `onChange` with the attribute's value whenever it changes, for the scope's life. */
const watchProps = (element: globalThis.Element, onChange: (json: string) => void) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const observer = new MutationObserver(() => onChange(element.getAttribute(PROPS_ATTRIBUTE) ?? ""))
			observer.observe(element, { attributes: true, attributeFilter: [PROPS_ATTRIBUTE] })
			return observer
		}),
		(observer) => Effect.sync(() => observer.disconnect()),
	)

export type NativePage = Readonly<{
	id: string
	init: (islandKey: string) => {
		model: NativeIslandModel
		commands: ReadonlyArray<Command.Command<NativeIslandMessage, never, Resources>>
	}
	view: ReturnType<typeof Submodel.defineView<NativeIslandModel, NativeIslandMessage, PageViewInputs>>
}>

/** One root's step: a report becomes the root's `PageOutMessage`. */
export const updateNativePage = (
	model: NativeIslandModel,
	message: NativeIslandMessage,
): Readonly<{ model: NativeIslandModel; outMessage?: PageOutMessage }> =>
	NativeIslandMessage.match(message, {
		Reported: ({ out }) => ({ model, outMessage: out }),
		CapturedResources: () => ({ model }),
		DeliveredIslandEvent: () => ({ model }),
	})

/** Registers an Effect UI page with Local's root under `id`. */
export const defineNativePage = <const Id extends string, Name extends string, Model, Msg, Events>(
	id: Id,
	// The component's own Model, messages and events are its business; only its props are ours.
	component: NativePageComponent<Name, Model, Msg, Events>,
): NativePage => {
	const RunIsland = Mount.defineStream(`RunLocalNativePage:${id}`, {
		args: { islandKey: Schema.String },
		messages: [NativeIslandMessage.Reported],
		execute: ({ element, islandKey }) =>
			Stream.callback<ReportedMessage>((queue) =>
				Effect.gen(function* () {
					const context = yield* Deferred.await(resources)
					const initial = element.getAttribute(PROPS_ATTRIBUTE) ?? ""
					const props = yield* Option.match(decodeProps(initial), {
						onNone: () => Effect.never,
						onSome: Effect.succeed,
					})
					const inbox = yield* openInbox(islandKey)
					const scope = yield* Effect.acquireRelease(Scope.make(), (made) =>
						Scope.close(made, Exit.void),
					)
					const container = element.ownerDocument.createElement("div")
					container.className = "contents"
					element.appendChild(container)
					yield* Effect.addFinalizer(() => Effect.sync(() => container.remove()))
					const root = yield* BrowserHost.mountEffect(component, Effect.succeed(props), container, {
						head: false,
						key: islandKey,
					}).pipe(
						Effect.provide([
							Layer.succeedContext(context),
							Outbox.make((out) =>
								Queue.offerUnsafe(queue, NativeIslandMessage.Reported({ out })),
							),
							Inbox.fromPubSub(inbox),
						]),
						Scope.provide(scope),
					)
					let last = initial
					yield* watchProps(element, (json) => {
						if (json === last) return
						last = json
						Option.map(decodeProps(json), root.setProps)
					})
					return yield* Effect.never
				}),
			),
	})

	return {
		id,
		init: (islandKey) => ({
			model: { _tag: "NativePage", pageId: id, islandKey: `${id}|${islandKey}` },
			commands: [CaptureResources()],
		}),
		view: Submodel.defineView<NativeIslandModel, NativeIslandMessage, PageViewInputs>(
			(model, inputs, h) =>
				model.pageId === id
					? h.div(
							[
								// Keyed, so another native page (or another id) gets a new element and mount.
								h.Key(model.islandKey),
								h.Class("contents"),
								h.DataAttribute("native-page", id),
								h.DataAttribute("native-props", islandPropsJson(inputs)),
								h.OnMount(RunIsland({ islandKey: model.islandKey })),
							],
							[],
						)
					: h.empty,
		),
	}
}
