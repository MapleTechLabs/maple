// The MCP Apps postMessage transport. The embedding host alone supplies
// tool results and proxies explicit user actions. No credentials enter the view.
import { resetView, show } from "./view"
import { main, status, type Host } from "./ui"

const host: Host = {}
const pending = new Map<number, { resolve: (value: Reply) => void; reject: (err: Error) => void }>()
let serial = 0
interface Reply {
	hostContext?: { theme?: string }
	hostCapabilities?: { serverTools?: object; updateModelContext?: { text?: object } }
	structuredContent?: Record<string, unknown>
	content?: { text?: string }[]
	isError?: boolean
}
interface Message {
	jsonrpc: string
	method?: string
	id?: number | string
	result?: Reply
	error?: { message: string }
	params?: Reply & { theme?: string }
}
function send(body: Record<string, unknown>) {
	window.parent.postMessage({ jsonrpc: "2.0", ...body }, "*")
}
function request(method: string, params: Record<string, unknown>) {
	return new Promise<Reply>((resolve, reject) => {
		const id = ++serial
		const timer = setTimeout(() => {
			pending.delete(id)
			reject(new Error("The host did not respond. Try again."))
		}, 30000)
		pending.set(id, {
			resolve: (value) => {
				clearTimeout(timer)
				resolve(value)
			},
			reject: (err) => {
				clearTimeout(timer)
				reject(err)
			},
		})
		send({ id, method, params })
	})
}
function data(result: Reply) {
	if (result?.isError || !result?.structuredContent)
		throw new Error(result?.content?.[0]?.text || "Maple returned no structured data.")
	return result.structuredContent
}
function theme(value?: string) {
	if (value === "dark" || value === "light") document.documentElement.style.colorScheme = value
}
let ready = false
const size = new ResizeObserver(() => {
	send({
		method: "ui/notifications/size-changed",
		params: { height: Math.ceil(document.body.getBoundingClientRect().height) },
	})
})
window.addEventListener("message", (event: MessageEvent<Message>) => {
	const msg = event.data
	if (event.source !== window.parent || msg?.jsonrpc !== "2.0") return
	if (!msg.method && typeof msg.id === "number") {
		const call = pending.get(msg.id)
		if (!call) return
		pending.delete(msg.id)
		if (msg.error) call.reject(new Error(msg.error.message))
		else if (msg.result) call.resolve(msg.result)
		else call.reject(new Error("Missing MCP result"))
		return
	}
	if (msg.method === "ui/resource-teardown") {
		ready = false
		resetView()
		size.disconnect()
		for (const call of pending.values()) call.reject(new Error("View closed"))
		pending.clear()
		send({ id: msg.id, result: {} })
		return
	}
	if (!ready || !msg.method) return
	switch (msg.method) {
		case "ping":
			if (msg.id !== undefined) send({ id: msg.id, result: {} })
			break
		case "ui/notifications/host-context-changed":
			theme(msg.params?.theme)
			break
		case "ui/notifications/tool-cancelled":
			resetView("Request cancelled.")
			break
		case "ui/notifications/tool-result":
			void Promise.resolve(msg.params ?? {})
				.then(data)
				.then((result) => show(result, host))
				.catch((err: unknown) => {
					resetView(String(err))
				})
			break
	}
})
request("ui/initialize", {
	protocolVersion: "2026-01-26",
	appInfo: { name: "Maple", version: "1.0.0" },
	appCapabilities: {},
})
	.then((reply) => {
		theme(reply.hostContext?.theme)
		if (reply.hostCapabilities?.serverTools)
			host.read = async (name, args) => data(await request("tools/call", { name, arguments: args }))
		if (reply.hostCapabilities?.updateModelContext?.text)
			host.select = async (traceId, spanId) => {
				if (!/^[a-f0-9]{32}$/i.test(traceId) || !/^[a-f0-9]{16}$/i.test(spanId))
					throw new Error("Invalid trace or span ID")
				await request("ui/update-model-context", {
					content: [{ type: "text", text: `Selected Maple trace ${traceId}, span ${spanId}.` }],
				})
			}
		ready = true
		send({ method: "ui/notifications/initialized", params: {} })
		size.observe(document.body)
	})
	.catch((err: unknown) => {
		main.textContent = "Could not connect to the MCP host."
		status.textContent = String(err)
	})
