// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import { Effect, Option, Queue, Stream } from "effect"
import * as Scene3d from "../../../page/service-map/scene3d"
import * as Tiles from "../../../page/service-map/tiles/update"

// The 3D and tile scenes' Mounts (Effect UI), as `page/service-map/scene3d` and `tiles/update`
// define them for Foldkit: each `import()`s its scene chunk, starts it on the canvas and feeds it
// the canvas's attribute changes; WebGL failing becomes `FailedScene`.

/** Loads a scene chunk and attaches it to `canvas` for the Mount's lifetime. */
const sceneStream = <Msg, Start>(
	canvas: HTMLElement,
	load: () => Promise<Start>,
	attach: (
		canvas: HTMLCanvasElement,
		start: Start,
		emit: (message: Msg) => void,
	) => Option.Option<() => void>,
	failed: Msg,
	what: string,
): Stream.Stream<Msg> =>
	!(canvas instanceof HTMLCanvasElement)
		? Stream.empty
		: Stream.callback<Msg>((queue) =>
				Effect.acquireRelease(
					Effect.tryPromise({
						try: load,
						catch: (cause) =>
							new Scene3d.SceneStartError({ message: `The ${what} chunk did not load`, cause }),
					}).pipe(
						Effect.flatMap((start) =>
							Effect.try({
								try: () =>
									attach(canvas, start, (message) => Queue.offerUnsafe(queue, message)),
								catch: (cause) =>
									new Scene3d.SceneStartError({
										message: `The ${what} did not start`,
										cause,
									}),
							}),
						),
						Effect.catch(() =>
							Effect.sync(() => {
								Queue.offerUnsafe(queue, failed)
								return Option.none<() => void>()
							}),
						),
					),
					(stop) => Effect.sync(() => Option.map(stop, (release) => release())),
				).pipe(Effect.flatMap(() => Effect.never)),
			)

/** The 3D canvas and its scene for the element's lifetime. */
export const MountScene3d = Mount.makeStream("MountServiceMapScene", {}, (canvas: HTMLElement) =>
	sceneStream<Scene3d.SceneMessage, Scene3d.StartScene>(
		canvas,
		() => import("../../../page/service-map/three/scene").then((loaded) => loaded.startScene),
		(element, start, emit) => Scene3d.attach(element, start, emit),
		Scene3d.Message.FailedScene(),
		"3D scene",
	),
)

/** The `<html>` theme class for the palette, now and on every flip. */
export const WatchSceneTheme = Mount.makeStream("WatchServiceMapSceneTheme", {}, () =>
	Stream.callback<ReturnType<typeof Scene3d.Message.ResolvedTheme>>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const root = document.documentElement
				const emit = () =>
					Queue.offerUnsafe(
						queue,
						Scene3d.Message.ResolvedTheme({ isDark: root.classList.contains("dark") }),
					)
				emit()
				const observer = new MutationObserver(emit)
				observer.observe(root, { attributes: true, attributeFilter: ["class"] })
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

/** The tile landscape's canvas and its scene for the element's lifetime. */
export const MountTilesScene = Mount.makeStream("MountServiceMapTiles", {}, (canvas: HTMLElement) =>
	sceneStream<Tiles.SceneMessage, Tiles.StartScene>(
		canvas,
		() => import("../../../page/service-map/tiles/scene").then((loaded) => loaded.startScene),
		(element, start, emit) => Tiles.attach(element, start, emit),
		Tiles.Message.FailedScene(),
		"landscape scene",
	),
)

/** The viewer's clock on mount and again every minute, so a map left open goes from day to night. */
export const WatchTilesClock = Mount.makeStream("WatchServiceMapTilesClock", {}, () =>
	Stream.callback<ReturnType<typeof Tiles.Message.TickedClock>>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const tick = () =>
					Queue.offerUnsafe(queue, Tiles.Message.TickedClock({ clock: Tiles.readClock() }))
				tick()
				return window.setInterval(tick, 60_000)
			}),
			(timer) => Effect.sync(() => window.clearInterval(timer)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
