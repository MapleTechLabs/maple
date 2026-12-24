#!/usr/bin/env bun
/**
 * `bun run generate:dots`: turns the homepage and footer plates into dot bitmaps, one pixel per dot.
 * `DotArt.astro` scales a bitmap by a whole number of pixels per dot and cuts the dots round, so
 * they are crisp at every size. The output is committed; run it after replacing a plate.
 */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

const root = fileURLToPath(new URL("..", import.meta.url))

/** `empty` and `full` are the plate levels that print no dots and every dot. A plate printed in dark
 * ink on amber has its `empty` above its `full`. `fadeLeft`
 * thins the dots out over that many columns, for a plate whose left edge is in view; `clearTop`
 * leaves that many rows empty, for leaves the plate's top edge would cut. */
const PLATES = [
	{
		name: "maple-rome",
		source: "art/maple-rome-dots.webp",
		cols: 640,
		fadeLeft: 90,
		clearTop: 13,
		empty: 20,
		full: 262,
		gamma: 1.7,
		ink: [237, 146, 53],
	},
	{
		name: "maple-rome-arch",
		source: "art/maple-rome-arch.webp",
		cols: 282,
		fadeLeft: 60,
		clearTop: 0,
		empty: 120,
		full: 30,
		gamma: 1,
		ink: [26, 23, 20],
	},
	{
		name: "maple-aqueduct",
		source: "art/maple-aqueduct.webp",
		cols: 640,
		fadeLeft: 0,
		clearTop: 0,
		empty: 225,
		full: 20,
		gamma: 1.3,
		ink: [26, 23, 20],
	},
	{
		name: "maple-footer-colonnade",
		source: "art/maple-footer-colonnade.webp",
		cols: 640,
		fadeLeft: 0,
		clearTop: 0,
		empty: 20,
		full: 262,
		gamma: 1.7,
		ink: [237, 146, 53],
	},
] as const

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]

for (const { name, source, cols, fadeLeft, clearTop, empty, full, gamma, ink } of PLATES) {
	const { data, info } = await sharp(join(root, source))
		.greyscale()
		.resize({ width: cols, kernel: "lanczos3" })
		.sharpen({ sigma: 1 })
		.raw()
		.toBuffer({ resolveWithObject: true })
	const pixels = Buffer.alloc(info.width * info.height * 4)
	const tones = Buffer.alloc(info.width * info.height)
	data.forEach((level, i) => {
		const x = i % info.width
		const y = Math.floor(i / info.width)
		const fade = y < clearTop ? 0 : Math.min(1, (x + 1) / Math.max(1, fadeLeft))
		const tone = Math.min(1, Math.max(0, (level - empty) / (full - empty))) ** gamma * fade
		const threshold = ((BAYER[(y % 4) * 4 + (x % 4)] ?? 0) + 0.5) / 16
		tones[i] = Math.round(tone * 255)
		if (tone > threshold) pixels.set([...ink, 255], i * 4)
	})
	const out = join(root, "public/art", name)
	const file = await sharp(pixels, { raw: { width: info.width, height: info.height, channels: 4 } })
		.png({ palette: true, colours: 2, compressionLevel: 9 })
		.toFile(`${out}-dots.png`)
	// The same picture before it is dithered, for `dot-art-live.ts` to dither again on every frame.
	const tone = await sharp(tones, { raw: { width: info.width, height: info.height, channels: 1 } })
		.webp({ quality: 88 })
		.toFile(`${out}-tone.webp`)
	console.log(
		`${name}: ${file.width}x${file.height} dots, ${Math.round(file.size / 1024)} KB, tone ${Math.round(tone.size / 1024)} KB`,
	)
}
