/**
 * Rasterises the status card with takumi (Rust layout and raster, as wasm). Shared by the Worker,
 * which hands it the wasm module and the fonts bundled as Data modules, and the sample script,
 * which reads both from disk.
 */
import { Renderer } from "@takumi-rs/wasm"
import {
	OG_CARD_HEIGHT,
	OG_CARD_WIDTH,
	OG_FONT_SUBSETS,
	type OgFontSubset,
	ogFontName,
	type StatusOgCard,
	statusOgCardNode,
} from "@maple/status-page"
import type { StatusPageThemeFont } from "@maple/domain/status-page"
import { Array as Arr, Effect, Record as Rec, Schema } from "effect"

/** TrueType bytes per theme font and subset; takumi ignores woff2 without an error. */
export type OgFonts = Readonly<
	Record<StatusPageThemeFont, Readonly<Record<OgFontSubset, ArrayBuffer | Uint8Array>>>
>

/** The card's logo: none (draw the name), or bytes the caller loaded and checked. */
export type OgLogo =
	| { readonly _tag: "none" }
	| { readonly _tag: "fetched"; readonly src: string; readonly data: Uint8Array }

export class OgRendererError extends Schema.TaggedError<OgRendererError>()("@maple/status/OgRendererError", {
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** Instantiates takumi's wasm; how depends on the runtime. */
export type OgWasmInit<E = OgRendererError> = Effect.Effect<void, E>

export type OgRender = (
	card: StatusOgCard,
	logo: OgLogo,
) => Effect.Effect<Uint8Array<ArrayBuffer>, OgRendererError>

export const makeOgRenderer = <E>(
	init: OgWasmInit<E>,
	fonts: OgFonts,
): Effect.Effect<OgRender, E | OgRendererError> =>
	Effect.gen(function* () {
		yield* init
		const engine = new Renderer()
		const registrations = Arr.flatMap(Rec.toEntries(fonts), ([font, subsets]) =>
			Arr.map(OG_FONT_SUBSETS, (subset) => ({
				name: ogFontName(font, subset),
				data: subsets[subset],
			})),
		)
		yield* Effect.forEach(
			registrations,
			(font) =>
				Effect.tryPromise({
					try: () => engine.registerFont(font),
					catch: (cause) =>
						new OgRendererError({ message: `Registering font ${font.name} failed`, cause }),
				}),
			{ concurrency: "unbounded", discard: true },
		)
		return (card: StatusOgCard, logo: OgLogo): Effect.Effect<Uint8Array<ArrayBuffer>, OgRendererError> =>
			Effect.tryPromise({
				try: () =>
					engine.render(statusOgCardNode(card, logo._tag !== "none"), {
						width: OG_CARD_WIDTH,
						height: OG_CARD_HEIGHT,
						format: "png",
						images: logo._tag === "fetched" ? [{ src: logo.src, data: logo.data }] : [],
					}),
				catch: (cause) => new OgRendererError({ message: "Rendering the preview failed", cause }),
			})
	})
