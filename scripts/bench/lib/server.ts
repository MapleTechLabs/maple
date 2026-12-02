/**
 * One static server for both builds, so serving is never the difference: files from `dist`, gzip
 * (cached per file), `index.html` for any path without a file (SPA routes), immutable caching for
 * hashed assets. Not `vite preview`: its version differs between the two refs.
 */
import { existsSync, statSync } from "node:fs"
import path from "node:path"

export interface StaticServer {
	readonly url: string
	readonly stop: () => void
}

const isFile = (file: string): boolean => existsSync(file) && statSync(file).isFile()

export const serveStatic = (root: string, options: { readonly spa: boolean }): StaticServer => {
	const gzipped = new Map<string, Blob>()
	const indexHtml = path.join(root, "index.html")
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request) => {
			const pathname = decodeURIComponent(new URL(request.url).pathname)
			const direct = path.join(root, pathname)
			const candidates = [direct, path.join(direct, "index.html"), `${direct}.html`]
			const found = candidates.find((file) => file.startsWith(root) && isFile(file))
			const file = found ?? (options.spa ? indexHtml : undefined)
			if (file === undefined || !isFile(file)) return new Response("not found", { status: 404 })
			const blob = Bun.file(file)
			const headers = new Headers({ "content-type": blob.type })
			headers.set(
				"cache-control",
				pathname.startsWith("/assets/") || pathname.startsWith("/_astro/")
					? "public, max-age=31536000, immutable"
					: "no-cache",
			)
			const compressible = /text|javascript|json|svg|css|wasm|xml/.test(blob.type)
			if (compressible && (request.headers.get("accept-encoding") ?? "").includes("gzip")) {
				const cached =
					gzipped.get(file) ?? new Blob([Bun.gzipSync(new Uint8Array(await blob.arrayBuffer()))])
				gzipped.set(file, cached)
				headers.set("content-encoding", "gzip")
				headers.set("vary", "accept-encoding")
				return new Response(cached, { headers })
			}
			return new Response(blob, { headers })
		},
	})
	return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) }
}
