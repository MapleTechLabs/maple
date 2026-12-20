import { Array as Arr, Option } from "effect"
import { expect, test } from "vitest"
import { type FrameworkId, sdkSnippets } from "./sdk-snippets"
import { NO_KEYS, serverKey, setupAgentPrompt, type SetupKeys, setupBlocks } from "./guided-setup"

const KEYS = { privateKey: "maple_sk_secret", publicKey: "maple_pk_public" }

const codeOf = (framework: FrameworkId, keys: SetupKeys = KEYS): string =>
	Arr.join(
		Arr.map(setupBlocks(framework, keys), (block) => block.code),
		"\n",
	)

const installOf = (framework: FrameworkId): string => {
	const install = Option.getOrThrow(
		Arr.findFirst(sdkSnippets, (entry) => entry.language === framework),
	).install
	return typeof install === "string" ? install : Arr.join(install.packages, " ")
}

test("setup snippets", () => {
	// the browser setup is the browser SDK with the public key, never the private one
	const code = codeOf("browser")
	expect.soft(code).toContain("MapleBrowser.init")
	expect.soft(code).toContain('ingestKey: "maple_pk_public"')
	expect.soft(code).not.toContain("maple_sk_secret")
	expect.soft(code).not.toContain("@vercel/otel")

	// server setups keep the private key in the environment, out of the source file
	for (const framework of ["nodejs", "nextjs", "python", "go", "java", "dotnet", "ruby", "rust"] as const) {
		const [env, source] = setupBlocks(framework, KEYS)
		expect.soft(env?.code).toContain("maple_sk_secret")
		expect.soft(source?.code).not.toContain("maple_sk_secret")
	}

	// runtimes with an agent trace every request instead of sending one test span
	expect.soft(codeOf("nodejs")).toContain("--require @opentelemetry/auto-instrumentations-node/register")
	expect.soft(codeOf("python")).toContain("opentelemetry-instrument python app.py")
	expect.soft(codeOf("go")).toContain("otelhttp.NewHandler")
	expect.soft(codeOf("java")).toContain("-javaagent:opentelemetry-javaagent.jar")
	for (const framework of ["nodejs", "python", "go"] as const)
		expect.soft(codeOf(framework)).not.toContain("hello-maple")

	// the Rust crates are pinned to versions built for each other and include TLS
	expect.soft(installOf("rust")).toContain("opentelemetry@0.31")
	expect.soft(installOf("rust")).toContain("tracing-opentelemetry@0.32")
	expect.soft(installOf("rust")).toContain("--features reqwest-rustls")

	// the coding-agent prompt carries the public key, never the private one
	expect.soft(setupAgentPrompt(KEYS)).toContain("Public ingest key: maple_pk_public")
	expect.soft(setupAgentPrompt(KEYS)).not.toContain("maple_sk_secret")
	expect.soft(setupAgentPrompt(NO_KEYS)).not.toContain("ingest key")

	// someone who can read only the public key gets it in server setups too
	const memberKeys = { privateKey: null, publicKey: "maple_pk_public" }
	expect.soft(codeOf("python", memberKeys)).toContain("x-maple-ingest-key=maple_pk_public")
	expect.soft(serverKey(memberKeys)).toBe("maple_pk_public")
	expect.soft(serverKey(KEYS)).toBe("maple_sk_secret")

	// without a key the setup shows a placeholder, never another key
	expect.soft(codeOf("nodejs", NO_KEYS)).toContain("x-maple-ingest-key=<your-ingest-key>")
	expect
		.soft(codeOf("browser", { privateKey: "maple_sk_secret", publicKey: null }))
		.toContain('ingestKey: "<your-ingest-key>"')
})
