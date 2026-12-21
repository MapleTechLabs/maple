/**
 * Rasterising the preview card, in the Worker.
 *
 * takumi is a Rust layout+raster engine compiled to wasm. The module is a
 * static import rather than bytes fetched at runtime because workerd refuses to
 * compile wasm it was not given as a module — `WebAssembly.compile` on fetched
 * bytes is dynamic code generation, which the runtime blocks.
 * `@takumi-rs/wasm/auto` resolves to the `workerd` export condition, which is
 * exactly that module.
 *
 * Fonts have no such restriction, so Geist is read from the deployed assets
 * (`public/og/*.ttf`, produced by `scripts/build-og-fonts.ts`) instead of being
 * bundled. Without them the card renders in takumi's built-in grotesque, which
 * is legible and is not Maple — the whole card is typography, so the typeface
 * is the design. **TrueType, not woff2**: the loader takes a woff2 buffer
 * without complaining and then ignores it.
 *
 * The renderer, the wasm instance and the fonts live in the `OgRenderer`
 * service, built once per isolate by the Worker's runtime. An isolate serves
 * many requests, and re-instantiating a 3.7 MB module per image would cost more
 * than the drawing does.
 */
import init, { Renderer, type Node } from "@takumi-rs/wasm"
import wasmModule from "@takumi-rs/wasm/auto"
import { Context, Effect, Layer, Option, Schema, SynchronizedRef } from "effect"
import { CARD_HEIGHT, CARD_WIDTH, DISPLAY_FONT, MONO_FONT } from "./card"

export interface AssetFetcher {
	fetch: (request: Request) => Promise<Response>
}

export class OgRenderError extends Schema.TaggedError<OgRenderError>()("@maple/web/OgRenderError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

const FONTS = [
	{ name: DISPLAY_FONT, path: "/og/geist-latin.ttf" },
	{ name: MONO_FONT, path: "/og/geist-mono-latin.ttf" },
] as const

const loadFont = (
	assets: AssetFetcher,
	path: string,
): Effect.Effect<Option.Option<Uint8Array>, OgRenderError> =>
	Effect.tryPromise({
		try: async () => {
			const response = await assets.fetch(new Request(`https://assets.invalid${path}`))
			return response.ok ? Option.some(new Uint8Array(await response.arrayBuffer())) : Option.none()
		},
		catch: (cause) => new OgRenderError({ message: `Could not read the font at ${path}`, cause }),
	})

const makeRenderer = (assets: AssetFetcher): Effect.Effect<Renderer, OgRenderError> =>
	Effect.gen(function* () {
		yield* Effect.tryPromise({
			try: () => init({ module_or_path: wasmModule }),
			catch: (cause) => new OgRenderError({ message: "Could not instantiate the renderer", cause }),
		})
		const engine = new Renderer()

		// A missing or unreadable font is not a failed render: the card still draws, in the
		// built-in face. Losing the preview entirely because an asset moved or transiently failed
		// would be the worse failure.
		yield* Effect.forEach(FONTS, (font) =>
			loadFont(assets, font.path).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.void,
						onSome: (data) =>
							Effect.tryPromise({
								try: () => engine.registerFont({ name: font.name, data }),
								catch: (cause) =>
									new OgRenderError({ message: `Could not register ${font.name}`, cause }),
							}),
					}),
				),
				Effect.tapError((error) =>
					Effect.logWarning("Skipping OG font after load/register failure").pipe(
						Effect.annotateLogs({
							font: font.name,
							path: font.path,
							message: error.message,
							cause: error.cause,
						}),
					),
				),
				Effect.orElseSucceed(() => undefined),
			),
		)

		return engine
	})

/**
 * An image the card references by URL, already fetched.
 *
 * takumi can be handed an image loader, but this Worker resolves the one
 * external image itself so the fetch has a timeout, a size cap and a scheme
 * check around it — the URL comes from the org directory, and a renderer that
 * will fetch whatever it is pointed at is a request forgery waiting to happen.
 */
export interface EmbeddedImage {
	readonly src: string
	readonly data: Uint8Array
}

interface RenderSize {
	readonly width: number
	readonly height: number
}

/**
 * The isolate's one takumi renderer.
 *
 * Built on the first render, with that request's assets binding (the same
 * binding every request sees). Only a successful renderer is cached; a failure
 * leaves the slot empty so a transient error recovers on the next request
 * instead of poisoning the isolate.
 */
export class OgRenderer extends Context.Service<
	OgRenderer,
	{
		/**
		 * Rasterise a node tree at an arbitrary size.
		 *
		 * The OG card is one fixed 1200×630 because that is what the `og:image:*`
		 * tags advertise; the alert chart is a different shape entirely, and both
		 * share the one expensive thing here: the renderer and its fonts.
		 */
		readonly render: (
			node: Node,
			assets: AssetFetcher,
			size: RenderSize,
			images?: ReadonlyArray<EmbeddedImage>,
		) => Effect.Effect<Uint8Array<ArrayBuffer>, OgRenderError>
	}
>()("@maple/web/og/OgRenderer") {
	static readonly make = Effect.gen(function* () {
		const slot = yield* SynchronizedRef.make(Option.none<Renderer>())

		const engineFor = (assets: AssetFetcher) =>
			SynchronizedRef.modifyEffect(slot, (current) =>
				Option.match(current, {
					onSome: (engine) => Effect.succeed([engine, current] as const),
					onNone: () =>
						Effect.map(makeRenderer(assets), (engine) => [engine, Option.some(engine)] as const),
				}),
			)

		return OgRenderer.of({
			render: (node, assets, size, images = []) =>
				Effect.flatMap(engineFor(assets), (engine) =>
					Effect.tryPromise({
						try: () => engine.render(node, { ...size, images: [...images] }),
						catch: (cause) =>
							new OgRenderError({ message: "The renderer rejected the card", cause }),
					}),
				),
		})
	})

	static readonly layer = Layer.effect(this, this.make)
}

/** The 1200×630 share card. */
export const renderOgCard = (
	node: Node,
	assets: AssetFetcher,
	images: ReadonlyArray<EmbeddedImage> = [],
): Effect.Effect<Uint8Array<ArrayBuffer>, OgRenderError, OgRenderer> =>
	Effect.gen(function* () {
		const renderer = yield* OgRenderer
		return yield* renderer.render(node, assets, { width: CARD_WIDTH, height: CARD_HEIGHT }, images)
	})
