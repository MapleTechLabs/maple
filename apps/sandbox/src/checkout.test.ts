import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import {
	SANDBOX_CHECKOUT_GRACE_MINUTES,
	SANDBOX_COMMAND_ENV_NAMES,
	SANDBOX_TRAILER,
	SandboxExecRequest,
	shellCommand,
	shellQuote,
} from "@maple/domain/sandbox"
import { Effect, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import {
	CLONE_TOKEN_ENV,
	SandboxCallError,
	checkoutDir,
	checkoutStatusScript,
	cloneRunner,
	cloneScript,
	cloneStateDir,
	commandArgv,
	ensureCheckout,
	execute,
	isTimedOut,
	parseTrailer,
	runExec,
	wrapCommand,
	type SandboxContainer,
} from "./checkout"

const SHA = Str.repeat(40)("a")
const TOKEN = "ghs_secret_token"

/** Whether `first` and then `second` both appear in `text`, in that order. */
const appearsBefore = (text: string, first: string, second: string): boolean =>
	Option.exists(Option.all([Str.indexOf(first)(text), Str.indexOf(second)(text)]), ([a, b]) => a < b)

const checkout = {
	repository: "octo/shop",
	sha: SHA,
	remoteUrl: "https://github.com/octo/shop.git",
	token: TOKEN,
}

const request = (overrides: Partial<SandboxExecRequest> = {}) =>
	new SandboxExecRequest({
		sandboxKey: "org_1:github:octo/shop",
		checkout,
		command: "git",
		args: ["grep", "-e", "card declined"],
		cwd: ".",
		timeoutMs: 30_000,
		maxOutputBytes: 1024,
		...overrides,
	})

const trailer = (
	exitCode: number,
	outBytes: number,
	errBytes: number,
	isolation: "isolated" | "unavailable" | "failed" = "isolated",
) => `\n${SANDBOX_TRAILER} ${exitCode} ${outBytes} ${errBytes} ${isolation}\n`

interface FakeOptions {
	/** Answers in order; the first is the checkout status script's. */
	readonly execs?: ReadonlyArray<{
		exitCode?: number
		stdout?: string
		stderr?: string
		timedOut?: boolean
	}>
	readonly failExec?: string
	readonly failSpawn?: string
}

/** A container that answers scripted results and records what it was asked to do. */
const fakeContainer = (options: FakeOptions, seen: string[] = []): SandboxContainer => {
	let next = 0
	return {
		exec: (command, execOptions) =>
			Effect.suspend(() => {
				seen.push(`exec:${command}${execOptions?.cwd ? ` @${execOptions.cwd}` : ""}`)
				if (options.failExec && next > 0)
					return Effect.fail(new SandboxCallError({ message: options.failExec }))
				const answer = options.execs?.[next++] ?? {}
				return Effect.succeed({
					exitCode: answer.exitCode ?? 0,
					stdout: answer.stdout ?? "",
					stderr: answer.stderr ?? "",
					duration: 7,
					timedOut: answer.timedOut ?? false,
				})
			}),
		spawn: (command, env) =>
			Effect.suspend(() => {
				seen.push(`spawn:${Arr.join(Rec.keys(env), ",")}`)
				if (Str.includes(TOKEN)(command)) seen.push("TOKEN-IN-COMMAND")
				return options.failSpawn
					? Effect.fail(new SandboxCallError({ message: options.failSpawn }))
					: Effect.void
			}),
	}
}

const status = (stdout: string) => ({ stdout: `${stdout}\n` })

describe("shell quoting", () => {
	it("survives quotes, spaces and dollar signs", () => {
		assert.strictEqual(shellQuote("it's $HOME"), `'it'\\''s $HOME'`)
		assert.strictEqual(shellCommand("git", ["grep", "a b"]), `'git' 'grep' 'a b'`)
	})
})

describe("wrapCommand", () => {
	it("drops privileges and runs only inside isolated network, mount, PID, IPC and UTS namespaces", () => {
		const wrapped = wrapCommand(request())
		const flags = "--net --mount --pid --ipc --uts --fork --kill-child --mount-proc"
		assert.include(wrapped, `unshare ${flags}`)
		assert.include(wrapped, "runuser -u maple-agent --")
		// The probe decides `ns` first, and the command runs only when it is `isolated`,
		// so a container that cannot isolate never runs it with egress.
		assert.isTrue(appearsBefore(wrapped, `unshare ${flags}`, 'if [ "$ns" = isolated ]'))
		assert.include(wrapped, "ns=unavailable")
	})

	it("mounts private bounded tmpfs over the shared temporary directories and, separately, HOME", () => {
		const wrapped = wrapCommand(request())
		assert.include(wrapped, "mount -t tmpfs -o size=1g,mode=1777 tmpfs /tmp")
		assert.include(wrapped, "for d in /var/tmp /dev/shm /run/lock; do")
		assert.include(wrapped, 'mount --bind /tmp "$d"')
		assert.include(wrapped, 'mount -t tmpfs -o size=1g,mode=700 tmpfs "$1"')
	})

	it("runs the command in a per-command cgroup v2 leaf and reaps it on exit or timeout", () => {
		const wrapped = wrapCommand(request())
		assert.include(wrapped, "/sys/fs/cgroup/maple-cmds/cmd-$$")
		assert.include(wrapped, 'echo 256 > "$cg/pids.max"')
		assert.include(wrapped, 'echo "$BASHPID" > "$cg/cgroup.procs"')
		assert.include(wrapped, 'echo 1 > "$cg/cgroup.kill"')
		assert.include(wrapped, 'rmdir "$cg"')
		assert.include(wrapped, "trap 'trap - EXIT; cleanup; exit 143' TERM INT")
		assert.isTrue(appearsBefore(wrapped, 'echo "$BASHPID" > "$cg/cgroup.procs"', 'sh "$h"'))
	})

	it("never uses `exec`, which would replace the shell running the wrapper", () => {
		// The trailer is printed after the command returns, so nothing may replace
		// the wrapper's own process.
		assert.notMatch(wrapCommand(request()), /(^|\s)exec\s/)
	})

	it("bounds each stream where it is produced and carries the real exit code out", () => {
		const wrapped = wrapCommand(request({ maxOutputBytes: 2048 }))
		assert.include(wrapped, "head -c 2048")
		assert.include(wrapped, `${SANDBOX_TRAILER} %s %s %s %s`)
		assert.include(wrapped, '"$rc" "$ob" "$eb" "$ns"')
	})
})

describe("wrapCommand's environment", () => {
	// Stand-ins for the container's privilege, mount and namespace tools on PATH, so the
	// program's own environment handling and nested namespace shell run as written on any host.
	const runWrapped = (
		command: string,
		args: ReadonlyArray<string> = [],
		options?: {
			readonly unshareFails?: boolean
			readonly mountFails?: boolean
			readonly cgroup?: { readonly root: string; readonly runDir: string }
		},
	) => {
		// Without a cgroup fixture, a root that does not exist, so a root run never touches the host's.
		const wrapped = wrapCommand(
			request({ command, args }),
			options?.cgroup
				? { cgroupRoot: options.cgroup.root, runDir: options.cgroup.runDir }
				: { cgroupRoot: "/nonexistent/maple-cgroup", runDir: "/nonexistent/maple-run" },
		)
		const harness = Arr.join(
			[
				"stubdir=$(mktemp -d)",
				"trap 'rm -rf \"$stubdir\"' EXIT",
				options?.unshareFails
					? `printf '#!/bin/sh\\nexit 1\\n' > "$stubdir/unshare"`
					: `printf '#!/bin/sh\\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done\\nexec "$@"\\n' > "$stubdir/unshare"`,
				`printf '#!/bin/sh\\nshift 3\\nexec "$@"\\n' > "$stubdir/runuser"`,
				`printf '#!/bin/sh\\nexit 0\\n' > "$stubdir/chown"`,
				// A failing mount still lets the 1m probe through, so setup fails after the probe passed.
				options?.mountFails
					? `printf '#!/bin/sh\\ncase "$*" in *size=1m,*) exit 0;; esac\\nexit 1\\n' > "$stubdir/mount"`
					: `printf '#!/bin/sh\\nexit 0\\n' > "$stubdir/mount"`,
				'chmod +x "$stubdir/unshare" "$stubdir/runuser" "$stubdir/chown" "$stubdir/mount"',
				`PATH="$stubdir:$PATH" bash -c ${shellQuote(wrapped)}`,
			],
			"\n",
		)
		const result = spawnSync("bash", ["-c", harness], { encoding: "utf8" })
		return Option.getOrThrow(parseTrailer(result.stdout))
	}
	const run = (command: string, args: ReadonlyArray<string> = []) => runWrapped(command, args).body
	const envOf = (body: string) =>
		new Map(
			Arr.flatMap(Str.split("\n")(body), (line): ReadonlyArray<readonly [string, string]> =>
				Option.match(Str.indexOf("=")(line), {
					onNone: () => [],
					onSome: (at) => [[Str.slice(0, at)(line), Str.slice(at + 1)(line)]],
				}),
			),
		)

	it("gives each command its own empty HOME, removed afterwards, and no global git config", () => {
		const first = envOf(run("env"))
		const second = envOf(run("env"))
		const firstHome = first.get("HOME")
		assert.isDefined(firstHome)
		assert.notStrictEqual(firstHome, second.get("HOME"))
		assert.isFalse(existsSync(firstHome))
		assert.strictEqual(first.get("GIT_CONFIG_GLOBAL"), "/dev/null")
		assert.strictEqual(first.get("GIT_CONFIG_NOSYSTEM"), undefined)
		assert.deepStrictEqual([...first.keys()].sort(), SANDBOX_COMMAND_ENV_NAMES)
	})

	it("starts each HOME empty, whatever the previous command left in its own", () => {
		run("sh", ["-c", 'echo "[user] name = left" > "$HOME/.gitconfig"'])
		assert.strictEqual(Str.trim(run("sh", ["-c", 'ls -A "$HOME" | wc -l | tr -d " "'])), "0")
	})

	it("preserves quotes, spaces and shell metacharacters across the nested namespace shell", () => {
		const payload = `it's "$HOME" $(echo nope) \`nope\``
		const ran = runWrapped("printf", ["%s", payload])
		assert.strictEqual(ran.trailer.exitCode, 0)
		assert.strictEqual(ran.trailer.isolation, "isolated")
		assert.strictEqual(ran.body, payload)
	})

	it("reports a failed jail setup as such, never as the command's own exit", () => {
		const ran = runWrapped("echo", ["should-not-run"], { mountFails: true })
		assert.strictEqual(ran.trailer.isolation, "failed")
		assert.strictEqual(ran.body, "")
	})

	it("puts the command in its own capped cgroup leaf and kills it afterwards", () => {
		// A directory shaped like a cgroup v2 root; plain files stand in for the control files.
		const fixture = mkdtempSync(join(tmpdir(), "maple-cgroup-"))
		const root = join(fixture, "cgroup")
		const runDir = join(fixture, "run")
		spawnSync("mkdir", ["-p", root, runDir])
		writeFileSync(join(root, "cgroup.procs"), "")
		const ran = runWrapped("echo", ["ran"], { cgroup: { root, runDir } })
		const cmds = join(root, "maple-cmds")
		const leaves = Arr.filter(readdirSync(cmds), Str.startsWith("cmd-"))
		const read = (name: string) => Str.trim(readFileSync(join(cmds, leaves[0] ?? "", name), "utf8"))
		const result = {
			ran: [ran.trailer.isolation, ran.trailer.exitCode, Str.trim(ran.body)],
			ready: existsSync(join(runDir, "maple-sandbox-cgroup-ready")),
			subtree: Str.trim(readFileSync(join(cmds, "cgroup.subtree_control"), "utf8")),
			leaves: leaves.length,
			limits: [read("pids.max"), read("memory.max"), read("memory.oom.group")],
			joined: /^\d+$/.test(read("cgroup.procs")),
			killed: read("cgroup.kill"),
		}
		rmSync(fixture, { recursive: true, force: true })
		assert.deepStrictEqual(result, {
			ran: ["isolated", 0, "ran"],
			ready: true,
			subtree: "+memory",
			leaves: 1,
			limits: ["256", String(2 * 1024 * 1024 * 1024), "1"],
			// macOS ships bash 3.2, which has no $BASHPID; the image and CI run bash 5.
			joined: spawnSync("bash", ["-c", '[ -n "$BASHPID" ]']).status === 0,
			killed: "1",
		})
	})

	it("refuses to run the command when namespaces cannot be opened", () => {
		const ran = runWrapped("echo", ["should-not-run"], { unshareFails: true })
		assert.strictEqual(ran.trailer.isolation, "unavailable")
		assert.strictEqual(ran.trailer.exitCode, 0)
		assert.strictEqual(ran.body, "")
	})
})

describe("parseTrailer", () => {
	it("splits the command's own output from the trailer", () => {
		const parsed = parseTrailer(`hello\nworld${trailer(1, 12, 0)}`)
		assert.isTrue(Option.isSome(parsed))
		if (Option.isSome(parsed)) {
			assert.strictEqual(parsed.value.body, "hello\nworld")
			assert.deepStrictEqual(parsed.value.trailer, {
				exitCode: 1,
				stdoutBytes: 12,
				stderrBytes: 0,
				isolation: "isolated",
			})
		}
	})

	it("takes the last trailer, so output that mimics one cannot displace it", () => {
		const parsed = parseTrailer(`${SANDBOX_TRAILER} 9 9 9 isolated\nreal${trailer(0, 4, 0)}`)
		assert.isTrue(Option.isSome(parsed))
		if (Option.isSome(parsed)) assert.strictEqual(parsed.value.trailer.exitCode, 0)
	})

	it("is none when the wrapper never finished", () => {
		assert.isTrue(Option.isNone(parseTrailer("partial output")))
	})
})

describe("cloneScript", () => {
	it("clones into a unique directory so concurrent callers cannot collide", () => {
		const script = cloneScript(checkout)
		assert.include(script, "mktemp -d")
		// `-T` refuses to nest, so the loser discards its copy instead of corrupting the winner's.
		assert.include(script, `mv -T "$t"`)
		assert.include(script, 'rm -rf "$t"')
	})

	it("reads the token from its own environment, never from its command line", () => {
		const script = cloneScript(checkout)
		assert.notInclude(script, TOKEN)
		assert.include(script, `password=$${CLONE_TOKEN_ENV}`)
		// Dropped once the fetch that needs it is done.
		assert.isTrue(appearsBefore(script, "fetch --quiet", `unset ${CLONE_TOKEN_ENV}`))
		assert.include(script, "chmod -R a+rX,go-w")
	})

	it("checks symlinks out as plain files, before the checkout, so none can be followed", () => {
		const script = cloneScript(checkout)
		assert.include(script, `config core.symlinks false`)
		assert.isTrue(appearsBefore(script, "core.symlinks false", "checkout --quiet --detach"))
	})

	it("never evicts a checkout or another clone's scratch directory still in use", () => {
		const script = cloneScript(checkout)
		// Six reviews of one repository at once each held a commit; evicting by count alone deleted
		// checkouts and in-flight clones out from under them.
		assert.include(script, `-maxdepth 0 -mmin +${SANDBOX_CHECKOUT_GRACE_MINUTES}`)
		// A scratch directory goes only once the clone that made it is no longer running.
		assert.include(script, `/.clone-'"$$"-XXXXXX`)
		assert.include(script, `if ! kill -0 "$pid"`)
	})
})

/** The fake container with the Durable Object's mirror backup calls, recorded or failing. */
const withMirror = (container: SandboxContainer, seen: string[]): SandboxContainer => ({
	...container,
	restoreMirror: Effect.sync(() => seen.push("restoreMirror")),
	backupMirror: Effect.sync(() => seen.push("backupMirror")),
})

describe("cloneScript's mirror", () => {
	it("fetches into one shared mirror under a lock, and checks out a shared clone of it", () => {
		const script = cloneScript(checkout)
		assert.include(script, `flock 9`)
		assert.include(script, "fetch --quiet --no-tags")
		assert.include(script, `+${SHA}:refs/maple/${SHA}`)
		assert.include(script, "clone --quiet --shared --no-checkout")
		// The lock is released before the checkout, which is local work another commit need not wait on.
		assert.isTrue(appearsBefore(script, "exec 9>&-", "checkout --quiet --detach"))
	})

	it("keeps the mirror and its lock out of the agent account's reach", () => {
		const script = cloneScript(checkout)
		assert.isTrue(appearsBefore(script, "umask 022", "fetch --quiet"))
		assert.include(script, "chmod 600 '/workspace/maple-mirror.lock'")
	})

	it("starts the mirror from a restored seed by moving it, not copying it", () => {
		const script = cloneScript(checkout)
		assert.include(script, `mv -T '/workspace/maple-seed' "$m"`)
		assert.notInclude(script, "cp -a")
		assert.include(script, "gc.auto 0")
	})

	it("fetches with the credential helper, never a token in the URL", () => {
		const script = cloneScript(checkout)
		assert.notInclude(script, TOKEN)
		assert.isTrue(appearsBefore(script, "credential.helper", "fetch --quiet"))
	})
})

describe("checkoutStatusScript", () => {
	const script = checkoutStatusScript(SHA)
	it("answers ready before it looks at any clone state", () => {
		assert.isTrue(appearsBefore(script, `${checkoutDir(SHA)}'/.git`, "exit-code"))
	})

	it("marks a ready checkout as used, so eviction keeps it", () => {
		assert.include(script, `touch -c '${checkoutDir(SHA)}'`)
		assert.isTrue(appearsBefore(script, "touch -c", "echo ready"))
	})

	it("claims with a mkdir that fails when another caller got there first", () => {
		assert.include(script, `if mkdir '${cloneStateDir(SHA)}' 2>/dev/null; then echo claimed`)
	})

	it("forgets a failed or lost clone as it reports it, so the next call clones again", () => {
		assert.match(script, /echo "failed \$code".*rm -rf/)
		assert.match(script, /echo lost;.*rm -rf/)
	})
})

describe("cloneRunner", () => {
	it("records the clone's pid, stderr and exit code under its state directory", () => {
		const runner = cloneRunner(checkout)
		const state = cloneStateDir(SHA)
		assert.include(runner, `echo $$ >'${state}'/pid`)
		assert.include(runner, `2>'${state}'/stderr.log`)
		assert.include(runner, `mv '${state}'/exit-code.tmp '${state}'/exit-code`)
		assert.notInclude(runner, TOKEN)
	})
})

describe("ensureCheckout", () => {
	it.effect("restores the mirror backup before starting a claimed clone", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			yield* ensureCheckout(
				withMirror(fakeContainer({ execs: [status("claimed")] }, seen), seen),
				checkout,
			)
			assert.isTrue(seen.indexOf("restoreMirror") < seen.indexOf(`spawn:${CLONE_TOKEN_ENV}`))
			assert.notInclude(seen, "backupMirror")
		}),
	)

	it.effect("asks for a mirror backup once a checkout is ready", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const result = yield* ensureCheckout(
				withMirror(fakeContainer({ execs: [status("ready")] }, seen), seen),
				checkout,
			)
			assert.isTrue(Option.isNone(result))
			assert.include(seen, "backupMirror")
			assert.notInclude(seen, "restoreMirror")
		}),
	)

	it.effect("does nothing more when the commit is already checked out", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const result = yield* ensureCheckout(fakeContainer({ execs: [status("ready")] }, seen), checkout)
			assert.isTrue(Option.isNone(result))
			assert.strictEqual(seen.length, 1)
		}),
	)

	it.effect("starts the claimed clone with the token in its environment only", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const result = yield* ensureCheckout(
				fakeContainer({ execs: [status("claimed")] }, seen),
				checkout,
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isSome(result)) assert.strictEqual(result.value._tag, "SandboxRunCheckoutPending")
			assert.include(seen, `spawn:${CLONE_TOKEN_ENV}`)
			assert.notInclude(seen, "TOKEN-IN-COMMAND")
		}),
	)

	it.effect("releases the claim when the clone cannot be started", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const failed = yield* Effect.exit(
				ensureCheckout(
					fakeContainer({ execs: [status("claimed")], failSpawn: "no container" }, seen),
					checkout,
				),
			)
			assert.strictEqual(failed._tag, "Failure")
			assert.include(seen.at(-1)!, `rm -rf '${cloneStateDir(SHA)}'`)
		}),
	)

	it.effect("waits on a clone another call already started rather than starting a second", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const result = yield* ensureCheckout(
				fakeContainer({ execs: [status("cloning")] }, seen),
				checkout,
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isSome(result)) assert.strictEqual(result.value._tag, "SandboxRunCheckoutPending")
			assert.notInclude(Arr.join(seen, " "), "spawn:")
		}),
	)

	it.effect("says the disk is full when a clone died with little space left", () =>
		Effect.gen(function* () {
			const full = yield* ensureCheckout(fakeContainer({ execs: [status("lost\n51200")] }), checkout)
			assert.isTrue(
				Option.isSome(full) && Str.includes("disk is nearly full (50 MB free)")(full.value.message),
			)
			const roomy = yield* ensureCheckout(fakeContainer({ execs: [status("lost\n9000000")] }), checkout)
			assert.isTrue(Option.isSome(roomy) && !Str.includes("disk")(roomy.value.message))
			const unknown = yield* ensureCheckout(fakeContainer({ execs: [status("lost")] }), checkout)
			assert.isTrue(Option.isSome(unknown) && !Str.includes("disk")(unknown.value.message))
		}),
	)

	it.effect("reports a failed clone without echoing the token", () =>
		Effect.gen(function* () {
			const result = yield* ensureCheckout(
				fakeContainer({ execs: [status(`failed 128\nfatal: could not read using ${TOKEN}`)] }),
				checkout,
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isSome(result)) {
				assert.strictEqual(result.value._tag, "SandboxRunCheckoutFailed")
				assert.include(result.value.message, "exit 128")
				assert.include(result.value.message, "<redacted>")
				assert.notInclude(result.value.message, TOKEN)
			}
		}),
	)

	it.effect("reports a clone that died without an exit code", () =>
		Effect.gen(function* () {
			const result = yield* ensureCheckout(fakeContainer({ execs: [status("lost")] }), checkout)
			assert.isTrue(Option.isSome(result) && result.value._tag === "SandboxRunCheckoutFailed")
		}),
	)
})

describe("runExec", () => {
	it.effect("runs the command in the checkout and reports the trailer's exit code", () =>
		Effect.gen(function* () {
			const seen: string[] = []
			const response = yield* runExec(
				fakeContainer(
					{ execs: [status("ready"), { stdout: `src/a.ts:1:x${trailer(1, 12, 0)}` }] },
					seen,
				),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunExited")
			if (response._tag === "SandboxRunExited") {
				// The wrapper always exits 0; the command's own status rides the trailer.
				assert.strictEqual(response.exitCode, 1)
				assert.strictEqual(response.stdout, "src/a.ts:1:x")
				assert.isFalse(response.stdoutTruncated)
			}
			assert.include(seen[1], `@${checkoutDir(SHA)}`)
		}),
	)

	it.effect("marks a stream the container had to cut", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({ execs: [status("ready"), { stdout: `abc${trailer(0, 99_999, 0)}` }] }),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunExited")
			if (response._tag === "SandboxRunExited") {
				assert.isTrue(response.stdoutTruncated)
				assert.strictEqual(response.stdoutBytes, 99_999)
			}
		}),
	)

	it.effect("marks a cut binary stream, whose lossy text re-encodes past its byte count", () =>
		Effect.gen(function* () {
			// 1024 invalid bytes kept of 2000: decoded, 1024 U+FFFD that re-encode to 3072 bytes.
			const response = yield* runExec(
				fakeContainer({
					execs: [
						status("ready"),
						{ stdout: `${Str.repeat(1024)("\uFFFD")}${trailer(0, 2000, 0)}` },
					],
				}),
				request({ maxOutputBytes: 1024 }),
			)
			assert.strictEqual(response._tag, "SandboxRunExited")
			if (response._tag === "SandboxRunExited") {
				assert.isTrue(response.stdoutTruncated)
				assert.isFalse(response.stderrTruncated)
			}
		}),
	)

	it.effect("reports a stream of exactly the bound as whole", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({
					execs: [status("ready"), { stdout: `${Str.repeat(1024)("a")}${trailer(0, 1024, 0)}` }],
				}),
				request({ maxOutputBytes: 1024 }),
			)
			assert.isTrue(response._tag === "SandboxRunExited" && !response.stdoutTruncated)
		}),
	)

	it.effect("refuses a no-egress command the container could not isolate", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({ execs: [status("ready"), { stdout: trailer(0, 0, 0, "unavailable") }] }),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunIsolationUnavailable")
		}),
	)

	it.effect("answers a failed jail setup as a command that never started", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({
					execs: [
						status("ready"),
						{ stdout: trailer(1, 0, 30, "failed"), stderr: "could not mount a private /tmp" },
					],
				}),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunUnavailable")
			if (response._tag === "SandboxRunUnavailable") assert.include(response.message, "private /tmp")
		}),
	)

	it.effect("reports a wrapper that never finished instead of inventing a result", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({ execs: [status("ready"), { stdout: "no trailer", stderr: "shell died" }] }),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunCheckoutFailed")
		}),
	)

	it.effect("reports a timeout as its own outcome", () =>
		Effect.gen(function* () {
			const response = yield* runExec(
				fakeContainer({ execs: [status("ready"), { exitCode: 124, timedOut: true }] }),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunTimedOut")
		}),
	)

	it.effect("stays a typed failure when the container errors", () =>
		Effect.gen(function* () {
			const failed = yield* Effect.exit(
				runExec(
					fakeContainer({ execs: [status("ready")], failExec: "the container stopped" }),
					request(),
				),
			)
			assert.strictEqual(failed._tag, "Failure")
		}),
	)
})

describe("execute", () => {
	it.effect("answers a container failure as unavailable, with the token redacted", () =>
		Effect.gen(function* () {
			const response = yield* execute(
				fakeContainer({
					execs: [status("ready")],
					failExec: `Failed to execute 'git clone' with ${TOKEN}`,
				}),
				request(),
			)
			assert.strictEqual(response._tag, "SandboxRunUnavailable")
			if (response._tag === "SandboxRunUnavailable") {
				assert.notInclude(response.message, TOKEN)
				assert.include(response.message, "<redacted>")
			}
		}),
	)
})

describe("commandArgv", () => {
	it("runs the command string in bash", () => {
		assert.deepStrictEqual(commandArgv("echo hi"), ["bash", "-c", "echo hi"])
	})

	it("bounds it with coreutils timeout, rounding up to whole seconds", () => {
		assert.deepStrictEqual(commandArgv("echo hi", 1_500), [
			"timeout",
			"--kill-after=5",
			"2",
			"bash",
			"-c",
			"echo hi",
		])
	})
})

describe("isTimedOut", () => {
	it("reads TERM and KILL exits past the deadline as a timeout", () => {
		assert.isTrue(isTimedOut(124, 30_000, 30_000))
		assert.isTrue(isTimedOut(137, 35_100, 30_000))
	})

	it("leaves a command's own 124 alone when it exited early", () => {
		assert.isFalse(isTimedOut(124, 200, 30_000))
		assert.isFalse(isTimedOut(124, 200))
	})
})
