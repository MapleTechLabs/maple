#!/usr/bin/env bun
/**
 * `bun run generate:art`: encodes the homepage illustrations in `art/` for the web. Each gets AVIF
 * copies at the widths its box needs, plus one WebP under the plain name for browsers without AVIF
 * and for the social cards. The output is committed, so run it after replacing an illustration.
 */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

const root = fileURLToPath(new URL("..", import.meta.url))
const ART = [
	{ name: "maple-rome-balanced", widths: [768, 1152, 1536], fallback: 1536 },
	{ name: "maple-rome-ultrawide", widths: [1920, 2560, 3840], fallback: 2560 },
	{ name: "maple-rome-arch", widths: [768, 1152, 1536], fallback: 1536 },
] as const

for (const { name, widths, fallback } of ART) {
	const master = sharp(join(root, "art", `${name}.webp`))
	const written = await Promise.all([
		...widths.map((width) =>
			master
				.clone()
				.resize({ width })
				.avif({ quality: 45 })
				.toFile(join(root, "public/art", `${name}-${width}.avif`)),
		),
		master
			.clone()
			.resize({ width: fallback })
			.webp({ quality: 70 })
			.toFile(join(root, "public/art", `${name}.webp`)),
	])
	console.log(
		`${name}: ${written.map((file) => `${file.width}w ${file.format} ${Math.round(file.size / 1024)} KB`).join(", ")}`,
	)
}
