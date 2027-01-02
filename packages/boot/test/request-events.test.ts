import { agentHeader, assertionHeader, requestIdHeader, spanHeader, traceparentHeader } from "@comms/protocol/headers";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { EventRecord } from "../src/events.ts";
import { launch } from "./fixtures/proxy-launch.ts";

const requestEvent = Schema.Struct({
	...EventRecord.fields,
	payload: Schema.Struct({
		trace_id: Schema.String,
		span_id: Schema.String,
		method: Schema.String,
		path: Schema.String,
		query: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
		query_truncated: Schema.optionalKey(Schema.Literal(true)),
		user_agent: Schema.optionalKey(Schema.String),
		status: Schema.Int,
		error_code: Schema.optionalKey(Schema.String),
		duration_ms: Schema.Finite,
		outcome: Schema.String,
		lost: Schema.optionalKey(Schema.Int),
	}).annotate({ parseOptions: { onExcessProperty: "error" } }),
});
const envelope = Schema.Struct({ items: Schema.Array(requestEvent), cursor: Schema.Int });
const decode = Schema.decodeUnknownSync(envelope);
const execute = promisify(execFile);
const inspect = async (data: string, statement: string) => {
	const { stdout } = await execute("bun", [
		join(import.meta.dirname, "fixtures/store.ts"),
		join(data, "boot.db"),
		statement,
	]);
	return Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(stdout);
};
// Logging tests inspect the durable writer through the real Events service, independently
// of the editable event-browsing HTTP product. Its publication fence still applies.
const recordedRequests = async (data: string) => {
	const { stdout } = await execute("bun", [
		join(import.meta.dirname, "fixtures/events-store.ts"),
		data,
		JSON.stringify({ op: "query", since: 0, types: ["http.request"] }),
	]);
	return Schema.decodeSync(
		Schema.fromJsonString(
			Schema.Struct({
				_tag: Schema.Literal("Success"),
				success: envelope,
			}),
		),
	)(stdout).success;
};
const seedAgent = async (data: string, name: string, scopes: readonly string[] = ["read"]) => {
	const token = randomBytes(32).toString("base64url"),
		id = randomBytes(16).toString("hex");
	const hash = createHash("sha256").update(token).digest("hex");
	await inspect(
		data,
		`INSERT INTO tokens VALUES ('${id}','${id}','${id}','${name}','access','${hash}','test','${JSON.stringify(scopes)}',9999999999999,0,NULL,NULL,NULL,NULL)`,
	);
	return { id, headers: { authorization: `Bearer ${token}` } };
};

it("records child requests and authentication refusals without query, body, credential or forged identity contents", async (test) => {
	const app = await launch(test);
	await expect.poll(async () => (await app.state()).state).toBe("live");
	const response = await app.fetch(`${app.url}/echo?token=query-secret`, {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			[agentHeader]: "forged",
			[requestIdHeader]: "forged",
			[assertionHeader]: "assertion-secret",
			traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
			tracestate: "credential=secret",
			baggage: "credential=secret",
			[traceparentHeader]: "forged",
		},
		body: "body-secret",
	});
	expect(response.headers.get(spanHeader)).toBeNull();
	const echo: unknown = await response.json();
	if (typeof echo !== "object" || !echo || !("requestId" in echo)) throw new Error("Missing request id");
	expect(echo).toMatchObject({
		trace: expect.stringMatching(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/),
		publicTrace: expect.stringMatching(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/),
		traceState: null,
		baggage: null,
	});
	expect(JSON.stringify(echo)).not.toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
	const query = () => recordedRequests(app.data);
	await expect.poll(async () => (await query()).items.length).toBe(1);
	const logged = (await query()).items[0];
	expect(logged).toMatchObject({
		actor: "rahul",
		instance: app.id,
		generation: 1,
		request_id: echo.requestId,
		topic: null,
		message_id: null,
		payload: { method: "POST", path: "/echo", status: 200, outcome: "completed" },
	});
	for (const secret of [
		"query-secret",
		"body-secret",
		"assertion-secret",
		"forged",
		"private/topic",
		"m_private",
		"private.ts",
		"annotations",
		app.cookie,
	])
		expect(JSON.stringify(logged)).not.toContain(secret);
	for (const headers of [{ [agentHeader]: "forged" }, { authorization: "Bearer invalid", [agentHeader]: "forged" }])
		expect((await fetch(`${app.url}/echo`, { headers })).status).toBe(401);
	await app.fetch(`${app.url}/health`);
	await app.fetch(`${app.url}/_boot/status`);
	const stream = await app.fetch(`${app.url}/_boot/events?since=${logged?.seq ?? 0}`);
	await stream.body?.cancel();
	await query();
	await query();
	await delay(100);
	expect((await query()).items).toHaveLength(3);
	const refused = (await query()).items.filter((event) => event.payload.status === 401);
	expect(refused).toHaveLength(2);
	for (const event of refused) expect(event).toMatchObject({ actor: "boot", instance: null, generation: 0 });
	const failed = await app.fetch(`${app.url}/disconnect`);
	expect(failed.status).toBe(503);
	await failed.text();
	await expect
		.poll(async () => (await query()).items.find((event) => event.payload.path === "/disconnect"))
		.toMatchObject({ level: "error", payload: { status: 503 } });
}, 10000);

it("logs completed streams after their last byte and disconnects once without retaining admission", async (test) => {
	const app = await launch(test, "controlled-stream");
	await expect.poll(async () => (await app.state()).state).toBe("live");
	const query = () => recordedRequests(app.data);
	const stream = await app.fetch(`${app.url}/stream`);
	const reader = stream.body?.getReader();
	if (!reader) throw new Error("Missing stream");
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("first\n");
	// Hold the child open across the store-query subprocess. Reading the first
	// client chunk alone does not prevent the proxy from draining a timed stream.
	await delay(350); // Also verify that request duration includes the held body.
	expect((await query()).items).toHaveLength(0);
	expect((await app.fetch(`${app.url}/release-stream`, { method: "POST" })).status).toBe(204);
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("second\n");
	expect((await reader.read()).done).toBe(true);
	await expect
		.poll(async () => (await query()).items.map((event) => event.payload.path).sort())
		.toEqual(["/release-stream", "/stream"]);
	expect((await query()).items.find((event) => event.payload.path === "/stream")).toMatchObject({
		payload: { path: "/stream", status: 200, outcome: "completed", duration_ms: expect.any(Number) },
	});
	const body = (await query()).items.find((event) => event.payload.path === "/stream")?.payload;
	if (!body) throw new Error("Missing duration");
	expect(body.duration_ms).toBeGreaterThan(300);
	const control = new AbortController();
	test.onTestFinished(() => control.abort());
	const held = await app.fetch(`${app.url}/hold-stream`, { method: "POST", signal: control.signal });
	const heldReader = held.body?.getReader();
	if (!heldReader) throw new Error("Missing held stream");
	await heldReader.read();
	control.abort();
	await heldReader.cancel().catch(() => {});
	await expect
		.poll(async () => (await query()).items.filter((event) => event.payload.path === "/hold-stream"))
		.toMatchObject([{ payload: { status: 200, outcome: "interrupted" } }]);
	await expect.poll(async () => (await app.fetch(`${app.url}/cancelled`)).text()).toBe("1");
	expect(await (await app.fetch(`${app.url}/_boot/status`)).json()).toMatchObject({
		traffic: { admitted: 0, queued: 0 },
	});
	await app.fetch(`${app.url}/empty`, { method: "HEAD" });
	await expect.poll(async () => (await query()).items.some((event) => event.payload.method === "HEAD")).toBe(true);
}, 10000);

it("fences stored request publication while direct boot diagnostics enforce actor visibility before pagination", async (test) => {
	const app = await launch(test, "normal", true);
	await expect.poll(async () => (await app.state()).state).toBe("live");
	const codex = await seedAgent(app.data, "codex"),
		claude = await seedAgent(app.data, "claude");
	const operation = async (op: string) => {
		const { stdout } = await execute("bun", [
			join(import.meta.dirname, "fixtures/events-store.ts"),
			app.data,
			JSON.stringify({ op, transaction: "http-test-pending", count: 1 }),
		]);
		const result = Schema.decodeSync(
			Schema.fromJsonString(
				Schema.Struct({
					_tag: Schema.String,
					failure: Schema.optionalKey(
						Schema.Struct({ _tag: Schema.optionalKey(Schema.String), code: Schema.optionalKey(Schema.String) }),
					),
				}),
			),
		)(stdout);
		// Keep failure tags/codes visible without printing SQL parameters or other stored contents.
		expect(result, `${op}: ${JSON.stringify(result)}`).toMatchObject({ _tag: "Success" });
	};
	await operation("reserve");
	await (await fetch(`${app.url}/api/me`, { headers: codex.headers })).text();
	await expect
		.poll(async () =>
			inspect(app.data, "SELECT count(*) AS n FROM events WHERE json_extract(event,'$.type')='http.request'"),
		)
		.toEqual([{ n: 1 }]);
	// App publication remains fenced; independent recovery diagnostics deliberately do not wait.
	expect((await recordedRequests(app.data)).items).toHaveLength(0);
	const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Int })))(
		await inspect(app.data, "SELECT seq FROM events WHERE type='http.request' ORDER BY seq"),
	);
	const first = rows[0];
	if (!first) throw Error("Missing recorded request");
	const path = `${app.url}/_boot/events?since=${first.seq - 1}&limit=1`;
	expect(decode(await (await fetch(path, { headers: codex.headers })).json()).items).toMatchObject([
		{ actor: "codex", instance: codex.id },
	]);
	expect(decode(await (await fetch(path, { headers: claude.headers })).json()).items).toHaveLength(0);
	await operation("abort");
	expect((await recordedRequests(app.data)).items).toMatchObject([{ actor: "codex", instance: codex.id }]);
	expect(decode(await (await app.fetch(`${app.url}/api/events?since=0&types=http.request`)).json()).items).toHaveLength(
		0,
	);
	await (await fetch(`${app.url}/api/me`, { headers: claude.headers })).text();
	await expect
		.poll(async () => decode(await (await fetch(path, { headers: claude.headers })).json()).items)
		.toMatchObject([{ actor: "claude", instance: claude.id }]);
	expect(decode(await (await fetch(path, { headers: codex.headers })).json()).items).toMatchObject([
		{ actor: "codex", instance: codex.id },
	]);
	expect(decode(await (await app.fetch(`${app.url}/_boot/events?since=${first.seq - 1}`)).json()).items).toHaveLength(
		2,
	);
}, 10000);

it("records readable query parameters, the user agent and boot's error code without storing a secret", async (test) => {
	const app = await launch(test);
	await expect.poll(async () => (await app.state()).state).toBe("live");
	const secrets = [randomBytes(32).toString("base64url"), "state-secret", "verifier-secret", "short1"];
	const authorize = new URLSearchParams({
		response_type: "code",
		state: secrets[1] ?? "",
		code_verifier: secrets[2] ?? "",
		invite: secrets[0] ?? "",
		pin: secrets[3] ?? "",
		resource: "https://chirp.cryo.wtf/mcp",
	});
	// A browser without a board credential is anonymous; boot refuses it before the app.
	const anonymous = await fetch(`${app.url}/mcp/oauth/authorize?${authorize}`, {
		headers: { "user-agent": "Mozilla/5.0 claude-test" },
	});
	expect(anonymous.status).toBe(401);
	const refusal: unknown = await anonymous.json();
	const unknown = await app.fetch(`${app.url}/_boot/nope?limit=5`);
	expect(unknown.status).toBe(501);
	await unknown.text();
	const echoed = await app.fetch(`${app.url}/echo?topic=project/thread&token=${secrets[0]}`);
	expect(echoed.status).toBe(200);
	await echoed.text();
	await expect.poll(async () => (await recordedRequests(app.data)).items.length).toBe(3);
	const [first, second, third] = (await recordedRequests(app.data)).items;
	expect(first).toMatchObject({
		actor: "boot",
		payload: {
			method: "GET",
			path: "/mcp/oauth/authorize",
			query: [
				["response_type", "code"],
				["state", "[redacted]"],
				["code_verifier", "[redacted]"],
				["invite", "[redacted]"],
				["pin", "[redacted]"],
				["resource", "https://chirp.cryo.wtf/mcp"],
			],
			user_agent: "Mozilla/5.0 claude-test",
			status: 401,
			error_code: expect.stringMatching(/^[a-z_]+$/),
		},
	});
	expect(refusal).toMatchObject({ error: { code: first?.payload.error_code } });
	expect(second).toMatchObject({
		actor: "rahul",
		payload: { path: "/_boot/nope", query: [["limit", "5"]], status: 501, error_code: "not_implemented" },
	});
	// Proxied app bodies are never read, so app responses carry no boot error code.
	expect(third?.payload).toMatchObject({
		path: "/echo",
		query: [
			["topic", "project/thread"],
			["token", "[redacted]"],
		],
		status: 200,
	});
	expect(third?.payload).not.toHaveProperty("error_code");
	const stored = JSON.stringify(await inspect(app.data, "SELECT event FROM events"));
	for (const secret of secrets) expect(stored).not.toContain(secret);
}, 10000);

it("lets fs agents read every request record, including human and anonymous ones, while other agents read only their own", async (test) => {
	const app = await launch(test);
	await expect.poll(async () => (await app.state()).state).toBe("live");
	const reader = await seedAgent(app.data, "reader"),
		builder = await seedAgent(app.data, "builder", ["read", "write", "fs"]);
	await (await app.fetch(`${app.url}/echo`)).text();
	await (await fetch(`${app.url}/mcp/oauth/token`, { method: "POST" })).text();
	await (await fetch(`${app.url}/echo`, { headers: reader.headers })).text();
	await expect.poll(async () => (await recordedRequests(app.data)).items.length).toBe(3);
	const actors = async (headers: Readonly<Record<string, string>>) => {
		const page = Schema.decodeUnknownSync(
			Schema.Struct({ items: Schema.Array(Schema.Struct({ type: Schema.String, actor: Schema.String })) }),
		)(await (await fetch(`${app.url}/_boot/events?limit=200`, { headers })).json());
		return page.items.filter((event) => event.type === "http.request").map((event) => event.actor);
	};
	expect(await actors(builder.headers)).toEqual(["rahul", "boot", "reader"]);
	expect(await actors(reader.headers)).toEqual(["reader"]);
	expect(await actors({ cookie: app.cookie })).toEqual(["rahul", "boot", "reader"]);
}, 10000);

it("hands each actor its own drops, even across a paused finalizer, and writes what is left when the queue drains", async () => {
	const stored = Schema.Struct({
		actor: Schema.String,
		generation: Schema.Int,
		path: Schema.optionalKey(Schema.String),
		outcome: Schema.String,
		lost: Schema.optionalKey(Schema.Int),
	});
	const record = Schema.NullOr(stored);
	const { stdout } = await execute("bun", [join(import.meta.dirname, "fixtures/request-event-handoff.ts")], {
		timeout: 30000,
	});
	const result = Schema.decodeUnknownSync(
		Schema.fromJsonString(
			Schema.Struct({
				filling: Schema.Int,
				handoff: Schema.Struct({ fill: Schema.Int, a: record, b: record, c: record, markers: Schema.Array(stored) }),
				actors: Schema.Struct({ fill: Schema.Int, x: record, y: record, markers: Schema.Array(stored) }),
				refused: Schema.Struct({ x: record, y: record, markers: Schema.Array(stored) }),
			}),
		),
	)(stdout.trim().split("\n").at(-1));
	const { handoff, actors, refused } = result;
	// A's record found the queue full again; B took the slot the writer freed while A paused.
	expect(handoff.a).toBeNull();
	expect(handoff.b).toEqual({
		actor: "boot",
		generation: 1,
		path: "/b",
		outcome: "completed",
		lost: result.filling - handoff.fill,
	});
	// No request followed A before the queue drained, so boot wrote its drop without waiting for C. A came from
	// generation 2 while the writer last took a generation 1 record; a lost record names no generation.
	expect(handoff.markers).toEqual([{ actor: "boot", generation: 0, outcome: "lost", lost: 1 }]);
	expect(handoff.c).toEqual({ actor: "boot", generation: 1, path: "/c", outcome: "completed" });
	// An agent that reads only its own records sees its own drops, never another actor's.
	expect(actors.x).toEqual({ actor: "x", generation: 1, path: "/x/carry", outcome: "completed", lost: 2 });
	expect(actors.y).toEqual({ actor: "y", generation: 1, path: "/y/clean", outcome: "completed" });
	expect(actors.markers).toEqual([
		{ actor: "boot", generation: 0, outcome: "lost", lost: result.filling - actors.fill },
	]);
	// A refused write returns as a record of the same actor once a later write succeeds.
	expect(refused.x).toBeNull();
	expect(refused.y).toEqual({ actor: "y", generation: 1, path: "/y/after", outcome: "completed" });
	expect(refused.markers).toEqual([{ actor: "x", generation: 0, outcome: "lost", lost: 1 }]);
}, 40000);

it("finishes HTTP response and traffic cleanup while its diagnostic writer waits on the boot SQL connection", async (test) => {
	const child = spawn("bun", [join(import.meta.dirname, "fixtures/request-event-contention.ts")], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	test.onTestFinished(async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, "exit");
		child.kill("SIGTERM");
		const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
		await exited;
		clearTimeout(kill);
	});
	await expect.poll(() => /Listening (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1], { timeout: 5000 }).toBeTruthy();
	const url = /Listening (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
	if (!url) throw new Error(output);
	const stats = async (): Promise<unknown> => (await fetch(`${url}/stats`)).json();
	const holding = fetch(`${url}/hold`).then((response) => response.text());
	try {
		await expect.poll(stats).toMatchObject({ held: true });
		const response = await fetch(`${url}/request`, { method: "POST", signal: AbortSignal.timeout(1000) });
		expect(await response.text()).toBe("response complete");
		await expect
			.poll(stats, { timeout: 500 })
			.toMatchObject({ attempts: 1, written: 0, traffic: { admitted: 0, queued: 0 } });
		// A full diagnostic queue still admits and completes every request.
		for (let n = 0; n < 300; n++)
			expect(await (await fetch(`${url}/request`, { method: "POST" })).text()).toBe("response complete");
		expect(output).toContain("http.request event queue full");
		// Keep the shared SQL connection held beyond the previous nominal finalizer timeout.
		await delay(2100);
		expect(await stats()).toMatchObject({ written: 0, traffic: { admitted: 0 } });
	} finally {
		await fetch(`${url}/release`);
		await holding;
	}
	// Nothing was queued after the 44 drops, so once the 257 queued records drain boot writes the count on its own.
	await expect.poll(stats, { timeout: 2000 }).toMatchObject({ written: 258, lost: 44 });
	await (await fetch(`${url}/request`)).text();
	await expect.poll(stats).toMatchObject({ written: 259, lost: 44 });
	await fetch(`${url}/fail`);
	expect(await (await fetch(`${url}/request`)).text()).toBe("response complete");
	await expect.poll(() => output).toContain("http.request event write failed");
	expect(output).not.toContain("private-diagnostic-secret");
	expect(await stats()).toMatchObject({ written: 259, traffic: { admitted: 0 } });
	await fetch(`${url}/repair`);
	// The refused write was the last request, so boot retries its count on its own once the store accepts it.
	await expect.poll(stats, { timeout: 5000 }).toMatchObject({ written: 260, lost: 45 });
	await (await fetch(`${url}/request`)).text();
	await expect.poll(stats).toMatchObject({ written: 261, lost: 45 });
}, 15000);

it("records boot auth and enrollment failures and app-down replies once without feed self-logging", async (test) => {
	const app = await launch(test, "exit");
	await expect.poll(async () => (await app.state()).state, { timeout: 10000 }).toBe("failed");
	const query = () => recordedRequests(app.data);
	for (const path of ["/_boot/auth/login/verify", "/auth/enroll", "/auth/refresh"]) {
		const response = await fetch(`${app.url}${path}?secret=query-secret`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[agentHeader]: "forged",
				[assertionHeader]: "assertion-secret",
			},
			body: JSON.stringify({ name: "forged", secret: "body-secret" }),
		});
		expect(response.status).toBeGreaterThanOrEqual(400);
		await response.text();
	}
	const unavailable = await app.fetch(`${app.url}/echo`, { headers: { "x-boot-secret": "forged-secret" } });
	expect(unavailable.status).toBe(503);
	await unavailable.text();
	await expect.poll(async () => (await query()).items.length).toBe(4);
	const logged = (await query()).items;
	for (const event of logged.filter((event) => event.payload.path !== "/echo"))
		expect(event).toMatchObject({ actor: "boot", instance: null, generation: 0, payload: { outcome: "completed" } });
	expect(logged.find((event) => event.payload.path === "/echo")).toMatchObject({
		actor: "rahul",
		instance: app.id,
		generation: 0,
		payload: { status: 503 },
	});
	expect(new Set(logged.map((event) => event.request_id)).size).toBe(4);
	for (const secret of ["query-secret", "body-secret", "assertion-secret", "forged", app.cookie])
		expect(JSON.stringify(logged)).not.toContain(secret);
	for (const path of [
		"/health",
		"/_boot/status",
		"/api/events",
		"/_boot/events",
		"/api/stream",
		"/_boot/seq",
		"/_kernel/ping",
	])
		await (await app.fetch(`${app.url}${path}`)).text();
	await delay(100);
	expect((await query()).items).toHaveLength(4);
}, 15000);

it("assigns one durable update check per day to a read/write agent only", async (test) => {
	const app = await launch(test);
	const url = app.url + "/_boot/updates/claim";
	const reader = await seedAgent(app.data, "reader");
	const writer = await seedAgent(app.data, "writer", ["read", "write"]);
	const second = await seedAgent(app.data, "other", ["read", "write"]);
	const claim = (agent: typeof writer) => fetch(url, { method: "POST", headers: agent.headers });
	expect((await fetch(url, { method: "POST" })).status).toBe(401);
	expect((await app.fetch(url, { method: "POST" })).status).toBe(403);
	expect((await claim(reader)).status).toBe(403);
	expect((await fetch(url, { headers: writer.headers })).status).toBe(405);
	const responses = await Promise.all([claim(writer), claim(second), claim(writer)]);
	expect(responses.map((r) => r.status).sort()).toEqual([200, 204, 204]);
	expect(await responses.find((r) => r.status === 200)?.json()).toMatchObject({
		policy: "ask",
		feed: "https://chirp.wiki/rss",
	});
	expect(await inspect(app.data, "SELECT value FROM settings WHERE key='update_claim'")).toHaveLength(1);
	await inspect(app.data, "UPDATE settings SET value='0' WHERE key='update_claim'");
	expect((await claim(second)).status).toBe(200);
	const exited = once(app.processHandle, "exit");
	app.processHandle.kill("SIGTERM");
	await exited;
	const restarted = await launch(test, "normal", false, { DATA_DIR: app.data });
	expect(
		(await fetch(restarted.url + "/_boot/updates/claim", { method: "POST", headers: writer.headers })).status,
	).toBe(204);
});

it.for(["off", "notify", "automatic", "invalid"])("honours operator update policy %s", async (policy, test) => {
	const app = await launch(test, "normal", false, { CHIRP_UPDATE_POLICY: policy });
	const writer = await seedAgent(app.data, "writer", ["read", "write"]);
	const response = await fetch(app.url + "/_boot/updates/claim", { method: "POST", headers: writer.headers });
	if (policy === "off" || policy === "invalid") {
		expect(response.status).toBe(204);
		expect(await inspect(app.data, "SELECT value FROM settings WHERE key='update_claim'")).toEqual([]);
	} else {
		expect(await response.json()).toMatchObject({ policy });
	}
});
