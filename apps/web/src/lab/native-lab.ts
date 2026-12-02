// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Lab entries with no Foldkit: `nativeLab` mounts one Effect UI component (its fixture Layers already
 * provided) on the lab's page, and `labShellPage` turns a component into a page `nativeShellLab` draws
 * inside the real native shell.
 */
import type { Component } from "@effect/ui"
import { BrowserHost, type Html } from "@effect/ui/html"
import { Array as Arr, Effect, Schema } from "effect"
import type { BreadcrumbEntry } from "../native/breadcrumb"
import { defineNativePage, type IslandServices } from "../native/island"
import { nativeTelemetry } from "../platform/telemetry"
import { ResourcesLive } from "../platform/resources"
import type { LabEntry } from "./define"
import type { NativeShellLabPage } from "./native-shell-lab"
// Dev only (its body sits behind `import.meta.hot`): keeps native pages' state across reloads.
import "../native/hot"

/** A component with its fixture Layers provided (`Component.provide`), as `BrowserHost.mountEffect` takes it. */
type LabComponent<Name extends string, Props, Model, Msg, Events> = Component.Component<
	Name,
	Props,
	Model,
	Msg,
	Events,
	never,
	Html.Elements
>

/** One component and its props, ready to mount on an element. */
export interface LabMount {
	readonly run: (element: HTMLElement) => Effect.Effect<void>
}

/** The element wrapping the component, as the old Foldkit lab frames drew it. */
export interface LabFrame {
	readonly class?: string
	readonly id?: string
}

export const labMount = <Name extends string, Props, Model, Msg, Events>(
	name: string,
	component: LabComponent<Name, Props, Model, Msg, Events>,
	props: Props,
): LabMount => ({
	run: (element) =>
		Effect.scoped(
			Effect.andThen(
				BrowserHost.mountEffect(component, Effect.succeed(props), element, {
					head: false,
					key: name,
				}),
				Effect.never,
			),
		),
})

const frameInto = (container: HTMLElement, frames: ReadonlyArray<LabFrame>): HTMLElement =>
	Arr.reduce(frames, container, (parent, frame) => {
		const element = document.createElement("div")
		if (frame.class !== undefined) element.className = frame.class
		if (frame.id !== undefined) element.id = frame.id
		parent.append(element)
		return element
	})

/**
 * A lab entry that mounts the component `pick` chooses from the page's query (`?item=`), inside the
 * `frames` (outermost first).
 */
export const nativeLab = (
	title: string,
	pick: (search: URLSearchParams) => LabMount,
	frames: ReadonlyArray<LabFrame> = [],
): LabEntry => ({
	title,
	start: (container) => {
		const mount = pick(new URLSearchParams(window.location.search))
		// Foldkit's lab runtime replaced the container; the boot splash goes the same way.
		container.querySelectorAll(":scope > .maple-bootshell").forEach((splash) => splash.remove())
		const element = frameInto(container, frames)
		Effect.runFork(mount.run(element).pipe(Effect.provide([nativeTelemetry, ResourcesLive])))
	},
})

/** Props a lab page is handed as they are: never encoded, so any value passes. */
const labProps = <Props>() => Schema.declare((_input: unknown): _input is Props => true)

/**
 * A component as a page of the native shell, on the route `nativeShellLab` enters (a lab path is
 * `NotFound` to the router, so the page owns that).
 */
export const labShellPage = <Name extends string, Props, Model, Msg, Events, R extends IslandServices>(
	id: string,
	component: Component.Component<Name, Props, Model, Msg, Events, R, Html.Elements>,
	props: Props,
	breadcrumbs: ReadonlyArray<BreadcrumbEntry>,
): NativeShellLabPage =>
	defineNativePage(id, component, {
		routes: ["NotFound"],
		props: () => props,
		propsSchema: labProps<Props>(),
		breadcrumbs,
	})
