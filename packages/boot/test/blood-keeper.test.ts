import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it, type TestContext } from "vitest";

const keeperBinary = join(import.meta.dirname, "../dist/child-keeper");

function hasNativeKeeper(): boolean {
	try {
		accessSync(keeperBinary, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

async function launch(test: TestContext, mode: "normal" | "resistant" | "hung") {
	const root = await mkdtemp(join(tmpdir(), "comms-blood-keeper-"));
	const entry = join(root, "child.ts");
	const receipt = join(root, "closed");
	const attempt = randomUUID();
	await writeFile(
		entry,
		`if (process.env.COMMS_CHILD_CONFIG || process.env.COMMS_BUN_EXEC) throw new Error("keeper environment leaked");
process.on("SIGTERM", () => {});
console.log("APP_READY");
if (process.env.MODE === "normal") setTimeout(() => process.exit(0), 250);
else if (process.env.MODE === "hung") { while (true) {} }
else setInterval(() => {}, 1000);
`,
	);
	const keeper = spawn(keeperBinary, [], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			COMMS_BUN_EXEC: process.execPath,
			COMMS_CHILD_CONFIG: JSON.stringify({
				entry,
				cwd: root,
				env: { MODE: mode },
				receipt,
				attempt,
			}),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	const capture = (chunk: Buffer) => {
		output = (output + chunk.toString()).slice(-16384);
	};
	keeper.stdout.on("data", capture);
	keeper.stderr.on("data", capture);
	const exited = () => keeper.exitCode !== null || keeper.signalCode !== null;
	let childPid: number | undefined;
	test.onTestFinished(async () => {
		if (!exited()) keeper.kill("SIGKILL");
		if (childPid !== undefined && alive(childPid)) process.kill(childPid, "SIGKILL");
		await expect.poll(() => exited(), { timeout: 5000 }).toBe(true);
		if (childPid !== undefined) {
			const pid = childPid;
			await expect.poll(() => alive(pid), { timeout: 5000 }).toBe(false);
		}
		await rm(root, { recursive: true, force: true });
	});
	await expect.poll(() => output, { timeout: 5000 }).toContain("APP_READY");
	const match = output.match(/COMMS_CHILD_PID=(\d+)/);
	if (!match?.[1]) throw new Error(`Keeper did not announce child: ${output}`);
	const pid = Number(match[1]);
	childPid = pid;
	return {
		keeper,
		receipt,
		attempt,
		childPid: pid,
		async closed() {
			await expect.poll(() => exited(), { timeout: 7000 }).toBe(true);
			expect(await readFile(receipt, "utf8")).toBe(attempt);
			expect((await stat(receipt)).mode & 0o777).toBe(0o600);
			expect(alive(pid)).toBe(false);
		},
	};
}

async function launchDescendants(test: TestContext, mode: "resistant" | "hung") {
	const root = await mkdtemp(join(tmpdir(), "comms-blood-descendants-"));
	const receipt = join(root, "closed");
	const attempt = randomUUID();
	const owner = spawn(
		"bun",
		[
			"-e",
			`import {spawn} from "node:child_process";
const keeper = spawn(process.env.KEEPER_BIN, [], {env: {COMMS_CHILD_CONFIG: process.env.COMMS_CHILD_CONFIG, COMMS_BUN_EXEC: process.execPath}, stdio:["pipe","inherit","inherit"]});
console.log("KEEPER_PID="+keeper.pid); keeper.on("exit",code=>process.exit(code??1));`,
		],
		{
			env: {
				PATH: process.env.PATH,
				KEEPER_BIN: keeperBinary,
				COMMS_CHILD_CONFIG: JSON.stringify({
					entry: join(import.meta.dirname, "fixtures/child-descendant.ts"),
					cwd: root,
					env: { DESCENDANT_DIRECTORY: root, DESCENDANT_MODE: mode },
					receipt,
					attempt,
				}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let output = "";
	const capture = (chunk: Buffer) => {
		output = (output + chunk.toString()).slice(-16384);
	};
	owner.stdout.on("data", capture);
	owner.stderr.on("data", capture);
	let pids: number[] = [];
	test.onTestFinished(async () => {
		if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
		const keeper = /KEEPER_PID=(\d+)/.exec(output)?.[1];
		for (const pid of [...pids, ...(keeper ? [Number(keeper)] : [])]) {
			if (alive(pid)) process.kill(pid, "SIGKILL");
		}
		await expect.poll(() => pids.every((pid) => !alive(pid)), { timeout: 5000 }).toBe(true);
		await rm(root, { recursive: true, force: true });
	});
	await expect.poll(() => output, { timeout: 5000 }).toContain("DESCENDANT_READY");
	const values: unknown = JSON.parse(await readFile(join(root, "pids"), "utf8"));
	if (!Array.isArray(values) || !values.every((value): value is number => typeof value === "number"))
		throw new Error("Invalid owned process ids");
	pids = values;
	const execute = promisify(execFile);
	const writes = async () => {
		const { stdout } = await execute("bun", [
			"-e",
			`import {Database} from "bun:sqlite"; const db=new Database(process.argv[1],{readonly:true}); console.log(db.query("SELECT n FROM writes").get().n); db.close();`,
			join(root, "writes.db"),
		]);
		return Number(stdout.trim());
	};
	return {
		root,
		owner,
		receipt,
		attempt,
		pids,
		writes,
		output: () => output,
		async closed() {
			await expect.poll(async () => readFile(receipt, "utf8").catch(() => output), { timeout: 7000 }).toBe(attempt);
			const count = await writes();
			await delay(100);
			expect(await writes()).toBe(count);
			expect(
				pids.every((pid) => !alive(pid)),
				output,
			).toBe(true);
		},
	};
}

describe.skipIf(!hasNativeKeeper())("native Blood child keeper", () => {
	it("exits after the child exits even while the parent lease remains open", async (test) => {
		const child = await launch(test, "normal");
		await child.closed();
		expect(child.keeper.stdin.writableEnded).toBe(false);
	});

	for (const mode of ["resistant", "hung"] as const) {
		it(`closes a ${mode} child after parent pipe EOF`, async (test) => {
			const child = await launch(test, mode);
			child.keeper.stdin.end();
			await child.closed();
		});
	}

	it("finishes child cleanup before acknowledging keeper termination", async (test) => {
		const child = await launch(test, "resistant");
		child.keeper.kill("SIGTERM");
		await child.closed();
	});

	it("never produces closure proof when the keeper is killed before cleanup", async (test) => {
		const child = await launch(test, "resistant");
		child.keeper.kill("SIGKILL");
		await expect.poll(() => child.keeper.signalCode, { timeout: 5000 }).toBe("SIGKILL");
		await delay(50);
		await expect(readFile(child.receipt)).rejects.toMatchObject({ code: "ENOENT" });
		expect(alive(child.childPid)).toBe(true);
	});

	it("closes resistant database-writing descendants before receipting a successful leader exit", async (test) => {
		const run = await launchDescendants(test, "resistant");
		const before = await run.writes();
		await expect.poll(run.writes).toBeGreaterThan(before);
		await writeFile(join(run.root, "exit-leader"), "exit");
		await run.closed();
	}, 12000);

	for (const mode of ["resistant", "hung"] as const) {
		it(`closes the ${mode} app group after abrupt boot lease-owner death`, async (test) => {
			const run = await launchDescendants(test, mode);
			expect(await run.writes()).toBeGreaterThan(0);
			run.owner.kill("SIGKILL");
			await run.closed();
		}, 12000);
	}
});
