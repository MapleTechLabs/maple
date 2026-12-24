#!/usr/bin/env bun
/**
 * `bun run generate:dots`: turns the homepage and footer engravings into tone plates for
 * `DotArt.astro`. A plate is one flat ink whose opacity is how densely the dots print there. The
 * output is committed; run it after replacing an engraving.
 */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

const root = fileURLToPath(new URL("..", import.meta.url))

const AMBER = [237, 146, 53] as const
const CHARCOAL = [26, 23, 20] as const

/** `empty` and `full` are the grey levels that print no dots and every dot, so charcoal ink on amber
 * has its `empty` above its `full`. `gamma` above 1 thins out the half-tones. */
const PLATES = [
	{
		name: "maple-rome",
		source: "art/maple-rome-balanced.webp",
		cols: 800,
		empty: 36,
		full: 135,
		gamma: 0.85,
		ink: AMBER,
	},
	{
		name: "maple-rome-wide",
		source: "art/maple-rome-ultrawide.webp",
		cols: 1400,
		empty: 36,
		full: 135,
		gamma: 0.85,
		ink: AMBER,
	},
	{
		name: "maple-rome-arch",
		source: "art/maple-rome-arch.webp",
		cols: 720,
		empty: 140,
		full: 40,
		gamma: 1,
		ink: CHARCOAL,
	},
	{
		name: "maple-panorama",
		source: "public/art/maple-compare-panorama.webp",
		cols: 1280,
		empty: 128,
		full: 62,
		gamma: 1.25,
		ink: CHARCOAL,
	},
	{
		name: "maple-footer",
		source: "art/maple-footer-courtyard.webp",
		cols: 1280,
		empty: 28,
		full: 105,
		gamma: 1,
		ink: AMBER,
	},
] as const

for (const { name, source, cols, empty, full, gamma, ink } of PLATES) {
	const { data, info } = await sharp(join(root, source))
		.greyscale()
		.resize({ width: cols, kernel: "lanczos3" })
		.sharpen({ sigma: 1 })
		.raw()
		.toBuffer({ resolveWithObject: true })
	const pixels = Buffer.alloc(info.width * info.height * 4)
	data.forEach((level, i) => {
		const tone = Math.min(1, Math.max(0, (level - empty) / (full - empty))) ** gamma
		pixels.set([...ink, Math.round(tone * 255)], i * 4)
	})
	const plate = await sharp(pixels, { raw: { width: info.width, height: info.height, channels: 4 } })
		.avif({ quality: 55 })
		.toFile(join(root, "public/art", `${name}-tone.avif`))
	console.log(`${name}: ${plate.width}x${plate.height}, ${Math.round(plate.size / 1024)} KB`)
}
