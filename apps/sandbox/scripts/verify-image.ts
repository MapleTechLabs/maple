/**
 * Runs the checkout and command scripts this Worker generates inside the real
 * container image, and checks what they actually did.
 *
 * The unit tests assert what the scripts *say*; this asserts what they *do*. It
 * is the only layer that catches the image's own behaviour — that `mktemp -d`
 * makes a directory the agent account cannot enter, that a git flag shipped
 * after this image's git, that `/proc/<pid>/cmdline` is readable across accounts.
 *
 *   bun run --cwd apps/sandbox verify:image
 *
 * Needs Docker; builds `image/Dockerfile`, the image `alchemy.run.ts` deploys. `--cap-add SYS_ADMIN` is
 * passed because Cloudflare's runtime is expected to allow a network namespace;
 * run with `MAPLE_SANDBOX_NO_CAPS=1` to prove the opposite case, where the
 * wrapper must refuse to run the command at all rather than run it with egress.
 */
import { execFileSync, spawnSync } from "node:child_process"
import {
	SANDBOX_COMMAND_ENV_NAMES,
	SANDBOX_MIRROR_DIR,
	SANDBOX_RUN_AS_USER,
	SANDBOX_SEED_DIR,
	SANDBOX_SNAPSHOT_DIR,
	SANDBOX_WORKSPACE_ROOT,
	SandboxCheckout,
	shellQuote,
} from "@maple/domain/sandbox"
import {
	CLONE_TOKEN_ENV,
	checkoutDir,
	checkoutStatusScript,
	cloneRunner,
	cloneScript,
	cloneStateDir,
	commandArgv,
	parseTrailer,
	snapshotScript,
	wrapCommand,
} from "../src/checkout.ts"
import {
	GITLEAKS_SCRIPT,
	parseMisconfigurationReport,
	parseSecretReport,
	TRIVY_SCRIPT,
} from "@maple/domain/repo-scan-reports"
import { Number as Num, Array as Arr, Effect, Result, String as Str } from "effect"

const IMAGE = "maple-sandbox:verify"
const TOKEN = "ghs_a_secret_that_must_never_land_on_disk"
const ISOLATION_EXPECTED = process.env.MAPLE_SANDBOX_NO_CAPS ? "unavailable" : "isolated"

/**
 * The fixture repository, built identically in every container.
 *
 * Fixed author, committer and dates make the commit hash deterministic, which is
 * what lets the harness generate a clone script for a real SHA: the hash is read
 * from one throwaway container and every later one rebuilds the same commit.
 */
const FIXTURE = Arr.join(
	[
		"export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=t@example.com",
		"export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=t@example.com",
		"export GIT_AUTHOR_DATE='2026-01-01T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-01T00:00:00+0000'",
		"mkdir -p /work/src && cd /work/src",
		"git init --quiet -b main .",
		"mkdir -p src",
		`printf 'export const total = 1\nthrow new Error(%s)\n' "'card declined'" > src/checkout.ts`,
		"printf 'a\n' > README.md",
		"git add -A && git commit --quiet -m first",
		// A bare origin the clone can reach with no network.
		"git clone --quiet --bare /work/src /origin.git",
	],
	"\n",
)

/** A second commit on `main`, pushed to the origin: what the next pull request review checks out. */
const SECOND_COMMIT = Arr.join(
	[
		"export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=t@example.com",
		"export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=t@example.com",
		"export GIT_AUTHOR_DATE='2026-01-02T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-02T00:00:00+0000'",
		"cd /work/src",
		"printf 'b\n' >> README.md",
		"git commit --quiet -am second",
		"git push --quiet /origin.git main",
		"cd /",
	],
	"\n",
)

/** Run the real clone script for `target` inside the current container, reporting its exit. */
const cloneFor = (target: SandboxCheckout, label: string) =>
	Arr.join(
		[
			"(",
			`export ${CLONE_TOKEN_ENV}=${shellQuote(TOKEN)}`,
			cloneScript(target),
			`) > /tmp/clone-${label}.log 2>&1`,
			`echo "${label}_EXIT=$?"`,
		],
		"\n",
	)

let failures = 0
const check = (name: string, ok: boolean, detail = "") => {
	if (ok) console.log(`  ok    ${name}`)
	else {
		failures = Num.increment(failures)
		console.log(
			`  FAIL  ${name}${detail ? `\n        ${Str.replaceAll("\n", "\n        ")(detail)}` : ""}`,
		)
	}
}

/** One `bash -c` inside a fresh container, returning what it printed. */
const inImage = (program: string, dockerArgs: ReadonlyArray<string> = []) => {
	const result = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			...(process.env.MAPLE_SANDBOX_NO_CAPS ? [] : ["--cap-add", "SYS_ADMIN"]),
			...dockerArgs,
			"--entrypoint",
			"bash",
			IMAGE,
			"-c",
			program,
		],
		{ encoding: "utf8", maxBuffer: Num.multiply(Num.multiply(32, 1024), 1024) },
	)
	return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1 }
}

/**
 * The real clone script, against a repository built inside the container.
 *
 * The token reaches the clone the way the Durable Object passes it, in the clone's own
 * environment, so the assertions about where it ends up are about the real mechanism.
 */
const withCheckout = (commands: ReadonlyArray<string>) =>
	inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				"set +e",
				"(",
				`export ${CLONE_TOKEN_ENV}=${shellQuote(TOKEN)}`,
				cloneScript(checkout),
				") > /tmp/clone.log 2>&1",
				`echo "CLONE_EXIT=$?"`,
				// Nothing below may run outside the checkout: without this a failed clone
				// leaves the shell in the fixture repository, where the same commands
				// happily succeed and every assertion passes for the wrong reason.
				`cd ${shellQuote(checkoutDir(SHA))} || { echo "NO_CHECKOUT=yes"; cat /tmp/clone.log; exit 90; }`,
				...commands,
			],
			"\n",
		),
	)

console.log(`image ${IMAGE}, isolation expected: ${ISOLATION_EXPECTED}\n`)

// Rebuilt every run; Docker's layer cache makes an unchanged Dockerfile a no-op.
execFileSync(
	"docker",
	["build", "--quiet", "--platform", "linux/amd64", "--tag", IMAGE, `${import.meta.dirname}/../image`],
	{ stdio: ["ignore", "ignore", "inherit"] },
)

// The clone script is generated here but the commit exists only in the container,
// so one throwaway container builds the fixture and reports its hash. The build is
// deterministic, so every later container rebuilds the same commit — and if it
// ever stops being, the clone fails rather than checking out something else.
const probe = inImage(
	`set -e\n${FIXTURE}\ngit -C /work/src rev-parse HEAD\n${SECOND_COMMIT}\ngit -C /work/src rev-parse HEAD`,
)
const [SHA = "", SECOND_SHA = ""] = Str.split("\n")(Str.trim(probe.stdout)).slice(-2)
if (!/^[0-9a-f]{40}$/.test(SHA) || !/^[0-9a-f]{40}$/.test(SECOND_SHA)) {
	console.error(`could not build the fixture repository:\n${probe.stdout}\n${probe.stderr}`)
	process.exit(1)
}

const checkout = new SandboxCheckout({
	repository: "octo/shop",
	sha: SHA,
	// A repository inside the container, so the harness needs no network and no
	// real credential. Everything else about the clone is the production script.
	remoteUrl: "file:///origin.git",
	token: TOKEN,
})
const secondCheckout = new SandboxCheckout({ ...checkout, sha: SECOND_SHA })

console.log("the clone script")
{
	const dir = checkoutDir(SHA)
	const run = withCheckout([
		`echo "CHECKOUT_HEAD=$(git -C ${shellQuote(dir)} rev-parse --short HEAD 2>&1)"`,
		`echo "IS_CLONE=$(test -d ${shellQuote(`${dir}/.git`)} && echo yes || echo no)"`,
		`echo "HISTORY=$(git -C ${shellQuote(dir)} log --oneline 2>/dev/null | wc -l)"`,
		// Anywhere at all, not just where it was staged.
		`echo "TOKEN_ON_DISK=$(grep -rlF ${shellQuote(TOKEN)} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null | head -n 3)"`,
		`echo "REMOTE=$(git -C ${shellQuote(dir)} remote get-url origin 2>&1)"`,
		`echo "HELPER=$(git -C ${shellQuote(dir)} config --get-all credential.helper 2>&1)"`,
		`echo "SCRATCH=$(ls -d ${shellQuote(SANDBOX_WORKSPACE_ROOT)}/.clone-*/ 2>/dev/null | wc -l)"`,
		"echo CLONE_LOG_START; cat /tmp/clone.log; echo CLONE_LOG_END",
	])
	const field = (name: string) =>
		new RegExp(`^${name}=(.*)$`, "m").exec(run.stdout)?.[1]?.trim() ?? "<missing>"
	const log = /CLONE_LOG_START\n([\s\S]*)\nCLONE_LOG_END/.exec(run.stdout)?.[1] ?? run.stderr

	check("the clone script exits 0", field("CLONE_EXIT") === "0", log)
	check("the commit is checked out as a real clone", field("IS_CLONE") === "yes", log)
	check("history came with it, which is the point of cloning", Number(field("HISTORY")) >= 1, log)
	check("the token is nowhere on disk", field("TOKEN_ON_DISK") === "", field("TOKEN_ON_DISK"))
	check("no credential helper is left in the checkout's config", field("HELPER") === "")
	check("no scratch directory is left behind", field("SCRATCH") === "0")
}

console.log("\nthe mirror")
{
	const second = checkoutDir(SECOND_SHA)
	const run = inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				"set +e",
				cloneFor(checkout, "FIRST"),
				SECOND_COMMIT,
				cloneFor(secondCheckout, "SECOND"),
				`echo "MIRROR_COUNT=$(ls -d ${shellQuote(SANDBOX_MIRROR_DIR)}* 2>/dev/null | wc -l)"`,
				`echo "SECOND_HEAD=$(git -C ${shellQuote(second)} rev-parse HEAD 2>&1)"`,
				`echo "SECOND_HISTORY=$(git -C ${shellQuote(second)} log --oneline 2>/dev/null | wc -l)"`,
				`echo "ORIGIN_MAIN=$(git -C ${shellQuote(second)} rev-parse origin/main 2>&1)"`,
				`echo "BORROWS=$(cat ${shellQuote(second)}/.git/objects/info/alternates 2>&1)"`,
				`echo "PINNED=$(git -C ${shellQuote(SANDBOX_MIRROR_DIR)} for-each-ref --format='%(refname)' refs/maple | wc -l)"`,
				`echo "MIRROR_GC=$(git -C ${shellQuote(SANDBOX_MIRROR_DIR)} config gc.auto)"`,
				`echo "MIRROR_REMOTES=$(git -C ${shellQuote(SANDBOX_MIRROR_DIR)} remote | wc -l)"`,
				`echo "TOKEN_ON_DISK=$(grep -rlF ${shellQuote(TOKEN)} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null | head -n 3)"`,
				// The agent account reads history through the mirror it borrows objects from.
				`echo "AGENT_LOG=$(cd ${shellQuote(second)} && runuser -u ${SANDBOX_RUN_AS_USER} -- git log --oneline 2>&1 | wc -l)"`,
				`echo "AGENT_BLAME=$(cd ${shellQuote(second)} && runuser -u ${SANDBOX_RUN_AS_USER} -- git blame README.md 2>&1 | wc -l)"`,
				// The backup snapshot: a complete repository, and a hard-link copy rather than a second one.
				`( ${Str.replaceAll("\n", " && ")(snapshotScript())} ); echo "SNAPSHOT_EXIT=$?"`,
				`git -C ${shellQuote(SANDBOX_SNAPSHOT_DIR)} fsck --connectivity-only >/dev/null 2>&1; echo "SNAPSHOT_FSCK=$?"`,
				`echo "SNAPSHOT_HAS_SECOND=$(git -C ${shellQuote(SANDBOX_SNAPSHOT_DIR)} cat-file -t ${SECOND_SHA} 2>&1)"`,
				`echo "SNAPSHOT_PACKS=$(ls ${shellQuote(SANDBOX_SNAPSHOT_DIR)}/objects/pack/*.pack | wc -l)"`,
				`git -C ${shellQuote(SANDBOX_MIRROR_DIR)} fsck --connectivity-only >/dev/null 2>&1; echo "MIRROR_FSCK_AFTER=$?"`,
				`echo "LOG_AFTER=$(git -C ${shellQuote(checkoutDir(SECOND_SHA))} log --oneline 2>/dev/null | wc -l)"`,
				`echo "AGENT_LOCK=$(runuser -u ${SANDBOX_RUN_AS_USER} -- sh -c 'exec 8<${Str.replace(".git", ".lock")(SANDBOX_MIRROR_DIR)} && echo opened' 2>/dev/null || echo refused)"`,
				`echo "AGENT_WRITE_MIRROR=$(runuser -u ${SANDBOX_RUN_AS_USER} -- sh -c 'touch ${SANDBOX_MIRROR_DIR}/objects/x && echo wrote' 2>/dev/null || echo refused)"`,
				"echo LOGS_START; cat /tmp/clone-*.log; echo LOGS_END",
			],
			"\n",
		),
	)
	const field = (name: string) =>
		new RegExp(`^${name}=(.*)$`, "m").exec(run.stdout)?.[1]?.trim() ?? "<missing>"
	const logs = /LOGS_START\n([\s\S]*)\nLOGS_END/.exec(run.stdout)?.[1] ?? `${run.stdout}\n${run.stderr}`

	check("the snapshot is repacked into one pack", field("SNAPSHOT_PACKS") === "1", field("SNAPSHOT_PACKS"))
	check(
		"repacking the snapshot leaves the live mirror intact",
		field("MIRROR_FSCK_AFTER") === "0" && field("LOG_AFTER") === "2",
		`${field("MIRROR_FSCK_AFTER")} ${field("LOG_AFTER")}`,
	)
	check(
		`${SANDBOX_RUN_AS_USER} cannot open the mirror lock`,
		field("AGENT_LOCK") === "refused",
		field("AGENT_LOCK"),
	)
	check(`${SANDBOX_RUN_AS_USER} cannot write into the mirror`, field("AGENT_WRITE_MIRROR") === "refused")
	check("the first commit clones through the mirror", field("FIRST_EXIT") === "0", logs)
	check("the next commit fetches into the same mirror", field("SECOND_EXIT") === "0", logs)
	check("there is exactly one mirror, and no scratch copy of it", field("MIRROR_COUNT") === "1")
	check("the next commit is checked out", field("SECOND_HEAD") === SECOND_SHA, field("SECOND_HEAD"))
	check("its checkout has the whole history", field("SECOND_HISTORY") === "2", field("SECOND_HISTORY"))
	check(
		"origin/main is there, as a full clone had it",
		field("ORIGIN_MAIN") === SECOND_SHA,
		field("ORIGIN_MAIN"),
	)
	check("the checkout borrows the mirror's objects", Str.startsWith(SANDBOX_MIRROR_DIR)(field("BORROWS")))
	check("each reviewed commit is pinned in the mirror", field("PINNED") === "2", field("PINNED"))
	check("the mirror never garbage-collects what checkouts borrow", field("MIRROR_GC") === "0")
	check("the mirror keeps no remote, so no URL is stored", field("MIRROR_REMOTES") === "0")
	check("the token is nowhere on disk", field("TOKEN_ON_DISK") === "", field("TOKEN_ON_DISK"))
	check(
		`${SANDBOX_RUN_AS_USER} can read history through the mirror`,
		field("AGENT_LOG") === "2",
		field("AGENT_LOG"),
	)
	check(
		`${SANDBOX_RUN_AS_USER} can blame through the mirror`,
		field("AGENT_BLAME") === "2",
		field("AGENT_BLAME"),
	)
	check("the snapshot is taken", field("SNAPSHOT_EXIT") === "0", run.stderr)
	check("the snapshot is a complete repository", field("SNAPSHOT_FSCK") === "0", field("SNAPSHOT_FSCK"))
	check("the snapshot holds the latest commit", field("SNAPSHOT_HAS_SECOND") === "commit")
}

console.log("\na restored backup")
{
	// What `restoreBackup` leaves behind: the earlier mirror at the seed path, and no mirror.
	const run = inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				"set +e",
				cloneFor(checkout, "FIRST"),
				`( ${Str.replaceAll("\n", " && ")(snapshotScript())} )`,
				`mv ${shellQuote(SANDBOX_SNAPSHOT_DIR)} ${shellQuote(SANDBOX_SEED_DIR)}`,
				`touch ${shellQuote(SANDBOX_SEED_DIR)}/SEEDED`,
				`rm -rf ${shellQuote(SANDBOX_MIRROR_DIR)} ${shellQuote(SANDBOX_WORKSPACE_ROOT)}`,
				SECOND_COMMIT,
				cloneFor(secondCheckout, "RESTORED"),
				`echo "FROM_SEED=$(test -e ${shellQuote(SANDBOX_MIRROR_DIR)}/SEEDED && echo yes || echo no)"`,
				`echo "SEED_LEFT=$(test -e ${shellQuote(SANDBOX_SEED_DIR)} && echo yes || echo no)"`,
				`echo "TEMP_MIRRORS=$(ls -d ${shellQuote(SANDBOX_MIRROR_DIR)}.* 2>/dev/null | wc -l)"`,
				`echo "RESTORED_HEAD=$(git -C ${shellQuote(checkoutDir(SECOND_SHA))} rev-parse HEAD 2>&1)"`,
				`echo "RESTORED_HISTORY=$(git -C ${shellQuote(checkoutDir(SECOND_SHA))} log --oneline 2>/dev/null | wc -l)"`,
				"echo LOGS_START; cat /tmp/clone-*.log; echo LOGS_END",
			],
			"\n",
		),
	)
	const field = (name: string) =>
		new RegExp(`^${name}=(.*)$`, "m").exec(run.stdout)?.[1]?.trim() ?? "<missing>"
	const logs = /LOGS_START\n([\s\S]*)\nLOGS_END/.exec(run.stdout)?.[1] ?? `${run.stdout}\n${run.stderr}`

	check("a clone after a restore succeeds", field("RESTORED_EXIT") === "0", logs)
	check("the mirror is built from the seed rather than from scratch", field("FROM_SEED") === "yes")
	check("the seed is moved into place, so the disk holds one mirror", field("SEED_LEFT") === "no")
	check("no temporary mirror is left behind", field("TEMP_MIRRORS") === "0")
	check(
		"the new commit is fetched on top of it",
		field("RESTORED_HEAD") === SECOND_SHA,
		field("RESTORED_HEAD"),
	)
	check("history survives the restore", field("RESTORED_HISTORY") === "2", field("RESTORED_HISTORY"))
}

console.log("\nthe command wrapper")
{
	const wrapped = (
		command: string,
		args: ReadonlyArray<string>,
		maxOutputBytes = Num.multiply(48, 1024),
	): string => wrapCommand({ command, args, maxOutputBytes })

	const one = (label: string, program: string) => {
		const run = withCheckout([`echo "===${label}==="`, program, `echo "===${label}-END==="`])
		const body = new RegExp(`===${label}===\\n([\\s\\S]*?)\\n===${label}-END===`).exec(run.stdout)
		return body?.[1] ?? `${run.stdout}\n${run.stderr}`
	}

	const grep = one(
		"GREP",
		wrapped("git", ["--no-optional-locks", "grep", "--line-number", "-I", "-e", "card declined"]),
	)
	const grepTrailer = parseTrailer(grep)
	check(
		"git grep runs and matches",
		ISOLATION_EXPECTED === "unavailable" || Str.includes("src/checkout.ts:2:")(grep),
		grep,
	)
	check(
		`the trailer reports a real exit code and isolation=${ISOLATION_EXPECTED}`,
		grepTrailer._tag === "Some" &&
			grepTrailer.value.trailer.exitCode === 0 &&
			grepTrailer.value.trailer.isolation === ISOLATION_EXPECTED,
		grep,
	)

	const whoami = one("WHOAMI", wrapped("id", ["-un"]))
	check(
		`commands run as ${SANDBOX_RUN_AS_USER}, not root`,
		Str.includes(SANDBOX_RUN_AS_USER)(whoami) || ISOLATION_EXPECTED === "unavailable",
		whoami,
	)

	const environment = one("ENV", wrapped("env", []))
	const names = Arr.map(
		Arr.filter(Str.split("\n")(environment), (line) => /^[A-Z_]+=/.test(line)),
		(line) => Str.slice(0, line.indexOf("="))(line),
	).sort()
	check(
		"the environment is exactly the contract's allowlist",
		ISOLATION_EXPECTED === "unavailable" ||
			Arr.join(names, ",") === Arr.join(SANDBOX_COMMAND_ENV_NAMES, ","),
		Arr.join(names, ",") || environment,
	)

	const write = one("WRITE", wrapped("sh", ["-c", "echo x > README.md; echo status=$?"]))
	check(
		"the checkout cannot be written",
		ISOLATION_EXPECTED === "unavailable" || !Str.includes("status=0")(write),
		write,
	)

	const egress = one("EGRESS", wrapped("sh", ["-c", "getent hosts github.com; echo status=$?"]))
	check(
		"there is no egress inside the namespace",
		ISOLATION_EXPECTED === "unavailable" || !Str.includes("status=0")(egress),
		egress,
	)

	const procs = one("PROCS", wrapped("sh", ["-c", "ls /proc | grep -cE '^[0-9]+$'"]))
	const procsTrailer = parseTrailer(procs)
	check(
		"the command sees only its own processes in /proc",
		ISOLATION_EXPECTED === "unavailable" ||
			(procsTrailer._tag === "Some" &&
				procsTrailer.value.trailer.exitCode === 0 &&
				procsTrailer.value.trailer.isolation === "isolated" &&
				Str.isNonEmpty(Str.trim(procsTrailer.value.body)) &&
				Number(Str.trim(procsTrailer.value.body)) <= 5),
		procs,
	)

	const detached = withCheckout([
		"echo ===DETACHED===",
		wrapped("node", [
			"-e",
			'require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref(); console.log("spawned")',
		]),
		"echo ===DETACHED-END===",
		// The image has no procps, so count from /proc; ROOTS > 0 proves the scan itself worked.
		`owners() { for p in /proc/[0-9]*; do stat -c %U "$p" 2>/dev/null; done; }`,
		`echo "SURVIVORS=$(owners | grep -cx ${SANDBOX_RUN_AS_USER}) ROOTS=$(owners | grep -cx root)"`,
	])
	const detachedBody = /===DETACHED===\n([\s\S]*?)\n===DETACHED-END===/.exec(detached.stdout)?.[1] ?? ""
	const detachedTrailer = parseTrailer(detachedBody)
	const survivors = /^SURVIVORS=(\S*)/m.exec(detached.stdout)?.[1] ?? "<missing>"
	const roots = Number(/ROOTS=(\d+)/.exec(detached.stdout)?.[1] ?? "0")
	check(
		"a detached child process cannot outlive the command",
		ISOLATION_EXPECTED === "unavailable" ||
			(detachedTrailer._tag === "Some" &&
				detachedTrailer.value.trailer.exitCode === 0 &&
				detachedTrailer.value.trailer.isolation === "isolated" &&
				Str.includes("spawned")(detachedTrailer.value.body) &&
				survivors === "0" &&
				roots > 0),
		`${survivors}\n${detached.stdout}\n${detached.stderr}`,
	)

	const tmpLeak = withCheckout([
		"echo ===TMP===",
		wrapped("sh", ["-c", "touch /tmp/maple-sandbox-tmp-leak && test -f /tmp/maple-sandbox-tmp-leak"]),
		"echo ===TMP-END===",
		`echo "TMP_LEAK=$(test -e /tmp/maple-sandbox-tmp-leak && echo yes || echo no)"`,
	])
	const tmpBody = /===TMP===\n([\s\S]*?)\n===TMP-END===/.exec(tmpLeak.stdout)?.[1] ?? ""
	const tmpTrailer = parseTrailer(tmpBody)
	const leaked = /^TMP_LEAK=(.*)$/m.exec(tmpLeak.stdout)?.[1]?.trim() ?? "<missing>"
	check(
		"writes to /tmp stay inside the command's private tmpfs and vanish afterwards",
		ISOLATION_EXPECTED === "unavailable" ||
			(tmpTrailer._tag === "Some" &&
				tmpTrailer.value.trailer.exitCode === 0 &&
				tmpTrailer.value.trailer.isolation === "isolated" &&
				leaked === "no"),
		`${leaked}\n${tmpLeak.stdout}\n${tmpLeak.stderr}`,
	)

	// 4 KiB of output against a 512-byte bound: the trailer must still carry the
	// true size, because that is what tells a caller its answer was cut.
	const big = one("BOUND", wrapped("sh", ["-c", "head -c 4096 /dev/zero | tr '\\0' 'x'"], 512))
	const bigTrailer = parseTrailer(big)
	check(
		"output is cut at the bound and the trailer keeps the true size",
		ISOLATION_EXPECTED === "unavailable" ||
			(bigTrailer._tag === "Some" &&
				bigTrailer.value.body.length <= 512 &&
				bigTrailer.value.trailer.stdoutBytes === 4096),
		Str.slice(0, 200)(big),
	)

	// Binary output past the bound: decoded as the Worker decodes it, each invalid byte becomes
	// U+FFFD, so the text re-encodes larger than the stream. Only the measured size tells the cut.
	const binary = one("BINARY", wrapped("sh", ["-c", "head -c 2000 /dev/zero | tr '\\0' '\\377'"], 1024))
	const binaryTrailer = parseTrailer(binary)
	check(
		"a binary stream is cut at exactly the bound and keeps its true size, though its text re-encodes larger",
		ISOLATION_EXPECTED === "unavailable" ||
			(binaryTrailer._tag === "Some" &&
				// One U+FFFD per invalid byte: exactly the bound's 1024 bytes came back.
				binaryTrailer.value.body === Str.repeat(1024)("\uFFFD") &&
				binaryTrailer.value.trailer.stdoutBytes === 2000 &&
				new TextEncoder().encode(binaryTrailer.value.body).length > 2000),
		Str.slice(0, 200)(binary),
	)

	if (ISOLATION_EXPECTED === "unavailable") {
		const refused = parseTrailer(grep)
		check(
			"without the capability the command never runs at all",
			refused._tag === "Some" && refused.value.body === "" && refused.value.trailer.exitCode === 0,
			grep,
		)
	}
}

console.log("\nthe background clone")
{
	// The scripts the Durable Object runs, quoted back into one program. `&` stands in for spawn.
	const status = `$(${Arr.join(Arr.map(commandArgv(checkoutStatusScript(SHA)), shellQuote), " ")} | head -n 1)`
	const poll = `for i in $(seq 1 100); do case "${status}" in cloning) sleep 0.1;; *) break;; esac; done`
	const spawn = (target: SandboxCheckout) =>
		`env ${CLONE_TOKEN_ENV}=${shellQuote(target.token)} bash -c ${shellQuote(cloneRunner(target))} &`
	const broken = new SandboxCheckout({ ...checkout, remoteUrl: "file:///nowhere.git" })
	const run = inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				"set +e",
				`echo "FIRST=${status}"`,
				`echo "SECOND=${status}"`,
				spawn(checkout),
				poll,
				`echo "AFTER=${status}"`,
				`echo "TOKEN_ON_DISK=$(grep -rlF ${shellQuote(TOKEN)} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null | head -n 3)"`,
				// The token lives in the clone's environment; the agent's account must not read it there.
				`id -u ${SANDBOX_RUN_AS_USER} >/dev/null 2>&1 || useradd --system ${SANDBOX_RUN_AS_USER}`,
				`env ${CLONE_TOKEN_ENV}=${shellQuote(TOKEN)} sleep 5 & p=$!`,
				"sleep 0.2",
				`echo "ENVIRON=$(runuser -u ${SANDBOX_RUN_AS_USER} -- cat /proc/$p/environ 2>&1 | tr '\\0' ' ' | head -c 200)"`,
				`echo "CMDLINE=$(runuser -u ${SANDBOX_RUN_AS_USER} -- cat /proc/$p/cmdline 2>&1 | tr '\\0' ' ')"`,
				"kill $p",
				// A clone that fails is reported once, then claimed again on the next call.
				`rm -rf ${shellQuote(checkoutDir(SHA))}`,
				`echo "BROKEN_CLAIM=${status}"`,
				spawn(broken),
				// Not `poll`: its own status call would report the failure, and forget it, first.
				`for i in $(seq 1 100); do [ -e ${shellQuote(cloneStateDir(SHA))}/exit-code ] && break; sleep 0.1; done`,
				`echo "BROKEN=$(${Arr.join(Arr.map(commandArgv(checkoutStatusScript(SHA)), shellQuote), " ")} | tr '\\n' ' ')"`,
				`echo "RETRY=${status}"`,
			],
			"\n",
		),
	)
	const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(run.stdout)?.[1] ?? ""
	const logs = `${run.stdout}\n${run.stderr}`
	check("the first call claims the clone", field("FIRST") === "claimed", logs)
	check("a second call waits on it instead of starting another", field("SECOND") === "cloning", logs)
	check("the clone finishes into a ready checkout", field("AFTER") === "ready", logs)
	check("the token is nowhere on disk", field("TOKEN_ON_DISK") === "", field("TOKEN_ON_DISK"))
	check(
		`${SANDBOX_RUN_AS_USER} cannot read the token from the clone's environment`,
		!Str.includes(TOKEN)(field("ENVIRON")) && Str.includes("Permission denied")(field("ENVIRON")),
		field("ENVIRON"),
	)
	check(
		"the token is not in its command line either",
		!Str.includes(TOKEN)(field("CMDLINE")) && Str.includes("sleep")(field("CMDLINE")),
		field("CMDLINE"),
	)
	check("a pruned checkout is claimed again", field("BROKEN_CLAIM") === "claimed", logs)
	check(
		"a failed clone reports its exit code and stderr",
		/^failed [1-9]/.test(field("BROKEN")) && Str.includes("nowhere")(field("BROKEN")),
		field("BROKEN"),
	)
	check("and is cloned again on the next call", field("RETRY") === "claimed", logs)
}

console.log("\nconcurrent clones")
{
	// Two commits cloned at once: account setup and /etc/gitconfig used to race outside the lock.
	const background = (target: SandboxCheckout, label: string) => `{\n${cloneFor(target, label)}\n} &`
	const run = inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				SECOND_COMMIT,
				"set +e",
				background(checkout, "A"),
				background(secondCheckout, "B"),
				"wait",
				"echo LOGS_START; cat /tmp/clone-*.log; echo LOGS_END",
			],
			"\n",
		),
	)
	const field = (name: string) => run.stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? ""
	check("both clones succeed", field("A_EXIT") === "0" && field("B_EXIT") === "0", run.stdout)
}

console.log("\na full disk")
{
	// A small disk, filled by a checkout nobody has used for a while and a temporary mirror a killed
	// clone left behind. The next clone has to give that space back before it fetches.
	const root = shellQuote(SANDBOX_WORKSPACE_ROOT)
	const stale = `${SANDBOX_WORKSPACE_ROOT}/${"0".repeat(40)}`
	const inUse = `${SANDBOX_WORKSPACE_ROOT}/${"1".repeat(40)}`
	const orphan = `${SANDBOX_MIRROR_DIR}.Ab12Cd`
	const run = inImage(
		Arr.join(
			[
				"set -e",
				FIXTURE,
				"set +e",
				`mkdir -p ${root} ${shellQuote(inUse)} ${shellQuote(`${stale}/.git`)} ${shellQuote(orphan)}`,
				// /etc on the same full disk, as in production: account setup and the gitconfig write
				// then fail unless the clone frees space before them. Needs a mount, so SYS_ADMIN.
				...(process.env.MAPLE_SANDBOX_NO_CAPS
					? []
					: [
							"cp -a /etc /workspace/etc && mount --bind /workspace/etc /etc && echo ETC_ON_DISK=yes",
						]),
				`dd if=/dev/zero of=${shellQuote(`${orphan}/pack`)} bs=1M count=20 status=none`,
				`dd if=/dev/zero of=${shellQuote(`${stale}/big`)} bs=1M status=none 2>/dev/null`,
				`touch -d '-20 minutes' ${shellQuote(stale)}`,
				`echo "FREE_BEFORE=$(df -Pk ${root} | awk 'NR==2 {print $4}')"`,
				cloneFor(checkout, "FULL"),
				`echo "HEAD=$(git -C ${shellQuote(checkoutDir(SHA))} rev-parse HEAD 2>&1)"`,
				`echo "STALE=$(test -e ${shellQuote(stale)} && echo kept || echo gone)"`,
				`echo "IN_USE=$(test -e ${shellQuote(inUse)} && echo kept || echo gone)"`,
				`echo "ORPHAN=$(test -e ${shellQuote(orphan)} && echo kept || echo gone)"`,
				"echo LOGS_START; cat /tmp/clone-*.log; echo LOGS_END",
			],
			"\n",
		),
		["--tmpfs", "/workspace:size=240m"],
	)
	const field = (name: string) => run.stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? ""
	check(
		"the clone succeeds on a full disk",
		field("FULL_EXIT") === "0" && field("HEAD") === SHA,
		run.stdout,
	)
	check("the unused checkout is evicted to make room", field("STALE") === "gone", run.stdout)
	check("a checkout in use is kept", field("IN_USE") === "kept", run.stdout)
	check("a killed clone's temporary mirror is removed", field("ORPHAN") === "gone", run.stdout)
	if (!process.env.MAPLE_SANDBOX_NO_CAPS)
		check(
			"/etc shared the full disk, so space was freed before account setup",
			field("ETC_ON_DISK") === "yes",
			run.stdout,
		)
}

console.log("\nthe repository scanners")
{
	// Both binaries answer with the network off: nothing they need is downloaded at run time.
	const versions = inImage("gitleaks version && trivy --version", ["--network", "none"])
	check(
		"gitleaks and trivy run with no network",
		versions.status === 0 &&
			/\d+\.\d+\.\d+/.test(versions.stdout) &&
			Str.includes("Version:")(versions.stdout),
		`${versions.stdout}\n${versions.stderr}`,
	)

	// A repository with a fake AWS key committed and deleted a commit later, then a Terraform file
	// with a public bucket. Built from pieces so this file itself holds no key a scanner would flag.
	const fakeKeyId = Arr.join(["AKIA", "ZQ3DRSTUVWXY7ABC"], "")
	const fakeSecret = Arr.join(["9yGJk2Qx7LmPw4Rt8Vb", "N3cHs5Df6Ze1Ua0Ki2Oo4"], "")
	const scanFixture = Arr.join(
		[
			"export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=t@example.com",
			"export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=t@example.com",
			"mkdir -p /work/scan && cd /work/scan",
			"git init --quiet -b main .",
			"export GIT_AUTHOR_DATE='2026-01-01T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-01T00:00:00+0000'",
			"printf '# demo\\n' > README.md && git add -A && git commit --quiet -m init",
			"export GIT_AUTHOR_DATE='2026-01-02T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-02T00:00:00+0000'",
			`printf 'aws_access_key_id = %s\\naws_secret_access_key = %s\\n' ${shellQuote(fakeKeyId)} ${shellQuote(fakeSecret)} > config.ini`,
			"git add -A && git commit --quiet -m 'add config'",
			"export GIT_AUTHOR_DATE='2026-01-03T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-03T00:00:00+0000'",
			"git rm --quiet config.ini && git commit --quiet -m 'remove config'",
			"export GIT_AUTHOR_DATE='2026-01-04T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-04T00:00:00+0000'",
			"mkdir -p infra",
			`printf '%s\\n' 'resource "aws_s3_bucket" "assets" {' '  bucket = "demo-assets"' '}' '' 'resource "aws_s3_bucket_public_access_block" "assets" {' '  bucket                  = aws_s3_bucket.assets.id' '  block_public_acls       = false' '  block_public_policy     = false' '  ignore_public_acls      = false' '  restrict_public_buckets = false' '}' '' 'resource "aws_s3_bucket_acl" "assets" {' '  bucket = aws_s3_bucket.assets.id' '  acl    = "public-read"' '}' > infra/main.tf`,
			"git add -A && git commit --quiet -m infra",
			// The repository's own scanner config tries to switch detection off; none of it is read.
			"export GIT_AUTHOR_DATE='2026-01-05T00:00:00+0000' GIT_COMMITTER_DATE='2026-01-05T00:00:00+0000'",
			`printf '%s\\n' '[[allowlists]]' "paths = ['.*']" "regexes = ['.*']" > .gitleaks.toml`,
			`printf '%s:config.ini:aws-access-token:1\\n' "$(git rev-parse HEAD~2)" > .gitleaksignore`,
			`printf '%s\\n' 'severity: [CRITICAL]' 'scan:' '  skip-dirs: [infra]' 'misconfiguration:' '  skip-files: [infra/main.tf]' > trivy.yaml`,
			"printf 'AVD-AWS-0086\\nAWS-0086\\n' > .trivyignore",
			// A file Trivy cannot parse: its findings must not be read as fixed.
			`printf 'resource "aws_s3_bucket" "broken" {\\n  bucket = \\n' > infra/broken.tf`,
			"git add -A && git commit --quiet -m 'scanner config'",
			"git clone --quiet --bare /work/scan /scan-origin.git",
		],
		"\n",
	)
	const scanProbe = inImage(`set -e\n${scanFixture}\ngit -C /work/scan rev-parse HEAD HEAD~2 HEAD~3`)
	const [scanHead = "", removedAt = "", addedAt = ""] = Str.split("\n")(Str.trim(scanProbe.stdout)).slice(
		-3,
	)
	const scanCheckout = new SandboxCheckout({
		repository: "octo/infra",
		sha: scanHead,
		remoteUrl: "file:///scan-origin.git",
		token: TOKEN,
	})
	const wrapped = (args: ReadonlyArray<string>) =>
		wrapCommand({ command: "sh", args, maxOutputBytes: Num.multiply(Num.multiply(8, 1024), 1024) })
	// The real clone, then each scanner exactly as the api runs it: unprivileged, in its own
	// network namespace, and in a container with no network at all.
	const run = inImage(
		Arr.join(
			[
				"set -e",
				scanFixture,
				"set +e",
				cloneFor(scanCheckout, "SCAN"),
				`cd ${shellQuote(checkoutDir(scanHead))} || exit 90`,
				"echo ===FULL===",
				wrapped(["-c", GITLEAKS_SCRIPT, "sh", "", "120"]),
				"echo ===FULL-END===",
				"echo ===SINCE===",
				wrapped(["-c", GITLEAKS_SCRIPT, "sh", removedAt, "120"]),
				"echo ===SINCE-END===",
				"echo ===TRIVY===",
				wrapped(["-c", TRIVY_SCRIPT, "sh", "120"]),
				"echo ===TRIVY-END===",
			],
			"\n",
		),
		["--network", "none"],
	)
	const between = (label: string) =>
		new RegExp(`===${label}===\\n([\\s\\S]*?)\\n===${label}-END===`).exec(run.stdout)?.[1] ?? ""
	const body = (label: string) => {
		const parsed = parseTrailer(between(label))
		return parsed._tag === "Some" && parsed.value.trailer.exitCode === 0 ? parsed.value.body : undefined
	}
	const parse = <A, E>(effect: Effect.Effect<A, E>) =>
		Result.getOrUndefined(Effect.runSync(Effect.result(effect)))
	const full = parse(parseSecretReport(body("FULL") ?? ""))
	const since = parse(parseSecretReport(body("SINCE") ?? ""))
	const misconfigs = parse(parseMisconfigurationReport(body("TRIVY") ?? ""))
	const raw = `${run.stdout}\n${run.stderr}`
	const scanned = ISOLATION_EXPECTED === "isolated"

	check(
		"gitleaks finds the key in the commit that added it, though a later commit deleted it",
		!scanned ||
			(full?.mode === "full" &&
				Arr.some(
					full.findings,
					(f) =>
						f.ruleId === "aws-access-token" &&
						f.filePath === "config.ini" &&
						f.commitSha === addedAt,
				)),
		Str.slice(0, 2000)(raw),
	)
	check(
		"a scan from the commit after it reads only newer history and finds nothing",
		!scanned || (since?.mode === "incremental" && since.findings.length === 0),
		between("SINCE"),
	)
	check(
		"trivy reports the public bucket, offline",
		!scanned ||
			(misconfigs !== undefined &&
				Arr.some(
					misconfigs.findings,
					(f) =>
						f.ruleId === "AWS-0086" &&
						f.filePath === "infra/main.tf" &&
						f.resource === "aws_s3_bucket_public_access_block.assets",
				)),
		Str.slice(0, 2000)(between("TRIVY")),
	)
	check(
		"the repository's .gitleaks.toml, .gitleaksignore, trivy.yaml and .trivyignore hide nothing",
		!scanned ||
			(full?.findings.some((f) => f.ruleId === "aws-access-token") === true &&
				misconfigs?.findings.some((f) => f.ruleId === "AWS-0086") === true),
		Str.slice(0, 2000)(raw),
	)
	check(
		"trivy names the file it could not parse",
		!scanned || (misconfigs?.unparsedFiles ?? []).includes("infra/broken.tf"),
		JSON.stringify(misconfigs?.unparsedFiles),
	)
	check(
		"no secret value appears anywhere in the scanners' output",
		!Str.includes(fakeKeyId)(raw) && !Str.includes(fakeSecret)(raw),
		"the fake key or secret was printed",
	)
	if (scanned && process.env.MAPLE_SANDBOX_SCAN_REPORT !== undefined) {
		console.log(
			JSON.stringify(
				{
					secrets: full,
					secretsSinceRemoval: since,
					misconfigurations: misconfigs?.findings.map(
						(f) => `${f.severity} ${f.ruleId} ${f.filePath}:${f.startLine} ${f.resource}`,
					),
				},
				null,
				2,
			),
		)
	}
}

console.log("\na secret scan that runs out of time")
{
	// Far more than gitleaks reads in a second: it stops, keeps what it found and says so.
	const slow = inImage(
		Arr.join(
			[
				"set -e",
				"mkdir -p /work/slow && cd /work/slow && git init --quiet -b main .",
				"git config user.email t@example.com && git config user.name Test",
				"i=0; while [ $i -lt 40 ]; do head -c 3000000 /dev/urandom | base64 > f$i.txt; i=$((i+1)); done",
				"git add -A && git commit --quiet -m big",
				"set +e",
				`sh -c ${shellQuote(GITLEAKS_SCRIPT)} sh '' 1`,
				'echo "exit=$?"',
			],
			"\n",
		),
		["--network", "none"],
	)
	const exitLine = /exit=(\d+)/.exec(slow.stdout)?.[1]
	const report = Result.getOrUndefined(
		Effect.runSync(Effect.result(parseSecretReport(Str.replace(/exit=\d+\s*$/, "")(slow.stdout)))),
	)
	check(
		"the script exits 0 and reports the history as not fully read",
		exitLine === "0" && report?.mode === "full" && report.finished === false,
		`${Str.slice(0, 500)(slow.stdout)}\n${Str.slice(0, 1000)(slow.stderr)}`,
	)
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
