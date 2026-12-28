import { assertionHeader } from "@comms/protocol/headers";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { conversation } from "./fixtures/conversation.ts";

it("relays two sessions through one enrollment across expiry and restart", async (test) => {
	const fixture = await conversation(test),
		app = await fixture.launch();
	await app.setup("owner");
	const cookie = await app.login();
	await app.ready(cookie, 60000);
	const dir = join(fixture.root, "relay"),
		config = join(fixture.root, "client"),
		socketPath = join(dir, "relay.sock");
	const env = { ...process.env, CHIRP_DIR: dir, CLAUDE_CONFIG_DIR: config };
	const entry = join(fixture.root, "chirp-relay");
	await promisify(execFile)("bun", [
		"build",
		join(import.meta.dirname, "../../relay/src/main.ts"),
		"--target=bun",
		"--outfile=" + entry,
	]);
	let output = "";
	const start = (...args: string[]) => {
		const child = spawn("bun", [entry, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk) => {
			output += chunk;
		});
		const stop = async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const done = once(child, "exit");
			child.kill();
			await done;
		};
		test.onTestFinished(stop);
		return { child, stop };
	};
	const enrollment = start("enroll", app.url, "laptop");
	const done = once(enrollment.child, "exit");
	await expect.poll(() => output.includes("/approve/")).toBe(true);
	const id = /\/approve\/(e_[\w-]+)/.exec(output)?.[1];
	if (!id) throw Error("Missing approval link");
	const params = { decision: "approve" as const, scopes: ["read", "write"], long_lived: false };
	const proof = await app.assertion({ id, ...params });
	expect(
		(
			await fetch(app.url + "/_boot/enroll/" + id + "/approve", {
				method: "POST",
				headers: { origin: "https://comms.test", "content-type": "application/json", [assertionHeader]: proof },
				body: JSON.stringify(params),
			})
		).status,
	).toBe(200);
	expect((await done)[0]).toBe(0);
	const tokens = () => readFile(join(dir, "tokens.json"), "utf8");
	const first = await tokens();
	const a = "11111111-1111-4111-8111-111111111111",
		b = "22222222-2222-4222-8222-222222222222";
	const local = (path: string, body?: unknown) =>
		new Promise<string>((resolve, reject) => {
			const req = request({ socketPath, path, method: body ? "POST" : "GET" }, (res) => {
				let text = "";
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => (res.statusCode === 200 ? resolve(text) : reject(Error("Relay HTTP " + res.statusCode))));
			});
			req.on("error", reject);
			req.end(body ? JSON.stringify(body) : undefined);
		});
	const next = (sid: string) => local("/next?sid=" + sid);
	const ready = () => expect.poll(() => local("/status").catch(() => "")).toContain("cursor");
	const daemon = start("serve");
	await ready();
	await mkdir(join(config, "sessions"), { recursive: true });
	for (const [sessionId, name, pid] of [
		[a, "Build", process.pid],
		[b, "Review", app.processHandle.pid],
	] as const)
		await writeFile(
			join(config, "sessions", pid + ".json"),
			JSON.stringify({ sessionId, name, pid, cwd: "/sample", startedAt: 123 }),
		);
	for (const file of ["config.json", "tokens.json", "state.json", "relay.sock"])
		expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
	expect((await stat(dir)).mode & 0o777).toBe(0o700);
	expect(await next(a)).toContain('"handle":"build"');
	expect(await next(b)).toContain('"handle":"review"');
	expect(await local("/mirror", { sid: a, to: "Review", text: "private sample" })).toContain('"mirrored":false');
	await fixture.sql(
		"UPDATE tokens SET created_at=created_at-90000000, expires_at=expires_at-90000000 WHERE agent='claude'",
		"boot.db",
	);
	const post = async (body: string) => {
		const response = await app.post("/api/messages", { topic: "demo", body }, cookie);
		expect(response.ok).toBe(true);
		return (await response.json()).seq;
	};
	const one = await post("@claude/build first");
	const two = await post("@claude/review second");
	await expect.poll(() => next(a)).toContain("first");
	expect(await next(a)).not.toContain("second");
	await expect.poll(() => next(b)).toContain("second");
	expect(await next(b)).not.toContain("first");
	expect((await tokens()) !== first).toBe(true);
	await local("/ack", { sid: a, seqs: [one] });
	await daemon.stop();
	const offline = await post("@claude/build offline");
	const file = join(config, "sessions", process.pid + ".json");
	const original = await readFile(file, "utf8");
	await writeFile(file, "{");
	start("serve", "--mirror");
	await ready();
	await expect.poll(() => output.includes("Retrying")).toBe(true);
	await writeFile(file, original);
	await expect.poll(() => next(a), { timeout: 10000 }).toContain("offline");
	expect(await local("/mirror", { sid: a, to: "Review!", text: "ambiguous" })).toContain('"mirrored":false');
	expect(await local("/mirror", { sid: a, to: "Review", text: "public copy" })).toContain('"mirrored":true');
	await expect(local("/mirror", { sid: a, to: "Review", text: "x".repeat(43) })).rejects.toThrow("422");
	expect(await next(a)).not.toContain("first");
	expect((await next(b)).match(/second/g)).toHaveLength(1);
	await local("/ack", { sid: a, seqs: [offline] });
	await local("/ack", { sid: b, seqs: [two] });
	const cli = (sid: string, ...args: string[]) =>
		promisify(execFile)("bun", [entry, ...args], { env: { ...env, CLAUDE_CODE_SESSION_ID: sid } });
	const result = await cli(a, "post", "demo", "@claude/review check this");
	const seq = /#(\d+)/.exec(result.stdout)?.[1];
	if (!seq) throw Error("Missing sequence");
	await expect.poll(() => next(b)).toContain("check this");
	await local("/ack", { sid: b, seqs: [Number(seq)] });
	await cli(b, "reply", seq, "looks good");
	await expect.poll(() => next(a)).toContain("looks good");
	expect(await next(b)).toContain('"items":[]');
	expect((await next(a)).match(/looks good/g)).toHaveLength(1);
	const page = await fetch(app.url + "/api/messages?since=0&mark=0", { headers: { cookie } });
	expect(page.ok).toBe(true);
	const contents = await page.text();
	expect(contents).toContain("looks good");
	expect(contents).not.toContain("private sample");
	expect(contents).toContain("public copy");
	expect(contents).not.toContain("ambiguous");
	for (const pair of [first, await tokens()]) {
		const { access, refresh } = JSON.parse(pair);
		expect(output.includes(access) || output.includes(refresh)).toBe(false);
	}
}, 90000);
