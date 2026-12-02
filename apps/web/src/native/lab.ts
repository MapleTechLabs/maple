// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A native page inside a Foldkit lab view: the lab draws one element and a Mount runs the page on
 * it with its fixture Layers (fake queries and Commands) provided, so a lab entry shows the real page
 * component, not a copy. Island phase only, like `island.ts`.
 */
import { BrowserHost, type Html } from "@effect/ui/html"
import { Effect, Stream } from "effect"
import { Mount } from "foldkit"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import type { MountAction } from "foldkit/mount"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { nativeTelemetry } from "../platform/telemetry"
// Dev only (its body sits behind `import.meta.hot`): keeps native pages' state across reloads.
import "./hot"

/** Never sent: a lab mount reports nothing, but a Foldkit Mount names at least one message. */
const NativeLabMessage = defineMessageUnion({ MountedNativeLabPage: {} })

/** A page with its fixture Layers already provided (`Component.provide`), so it needs nothing more. */
type LabComponent<Name extends string, Props, Model, Msg, Events> = Parameters<
	typeof BrowserHost.mountEffect<Name, Props, Model, Msg, Events, never, Html.Elements>
>[0]

/** A Mount that never dispatches, as any lab's message type. */
const silent = <M>(
	action: MountAction<typeof NativeLabMessage.MountedNativeLabPage.Type>,
): MountAction<M> => ({
	...action,
	f: (element, viewStateChanges) => Stream.drain(action.f(element, viewStateChanges)),
})

/**
 * Defines one lab entry's native page: call the result in a lab view as `page(h)`. `name` keeps
 * the Mount's name unique in the lab.
 */
export const nativeLabPage = <Name extends string, Props, Model, Msg, Events>(
	name: string,
	component: LabComponent<Name, Props, Model, Msg, Events>,
	props: Props,
) => {
	const RunLabPage = Mount.defineStream(`NativeLabPage:${name}`, {
		messages: [NativeLabMessage.MountedNativeLabPage],
		execute: ({ element }) =>
			Stream.fromEffectDrain(
				Effect.scoped(
					Effect.andThen(
						BrowserHost.mountEffect(component, Effect.succeed(props), element, {
							head: false,
							key: name,
							// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the lab page's mount is its entry point
						}).pipe(Effect.provide(nativeTelemetry)),
						Effect.never,
					),
				),
			),
	})
	return <M>(h: HtmlBuilder<M>): FoldkitHtml =>
		h.div(
			[
				h.Class("contents"),
				h.DataAttribute("native-lab-page", name),
				h.OnMount(silent<M>(RunLabPage())),
			],
			[],
		)
}
