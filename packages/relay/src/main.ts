#!/usr/bin/env bun
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Clock, Config, Console, Effect, FileSystem, Layer, Schema, Semaphore, Stdio } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	HttpClientRequest,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/unstable/http";
import { board, enroll, files } from "./board.ts";
import { looksSecret } from "./route.ts";
import { ack, advance, claim, expired, handle, live, retain, session, State, type Session } from "./sessions.ts";

const Entry = Schema.Struct({
	pid: Schema.Int,
	sessionId: Schema.String,
	name: Schema.String,
	cwd: Schema.String,
	startedAt: Schema.Int,
});
const registry = (fs: FileSystem.FileSystem, dir: string) =>
	Effect.gen(function* () {
		const names = (yield* fs.exists(dir)) ? yield* fs.readDirectory(dir) : [];
		// An unreadable row stays offline. Only a verified row may collect mail.
		const rows = yield* Effect.forEach(
			names.filter((name) => /^\d+\.json$/.test(name)),
			(name) =>
				Effect.gen(function* () {
					const e = yield* Schema.decodeEffect(Schema.fromJsonString(Entry))(
						yield* fs.readFileString(dir + "/" + name),
					);
					if (
						name !== e.pid + ".json" ||
						e.pid <= 0 ||
						!running(e.pid) ||
						!/^[0-9a-f-]{36}$/i.test(e.sessionId) ||
						!handle(e.name) ||
						looksSecret(e.name) ||
						looksSecret(handle(e.name))
					)
						return;
					return { ...session(e.sessionId, e.name, e.cwd.split("/").at(-1) ?? "", e.pid, e.startedAt), name: e.name };
				}).pipe(Effect.catch(() => Effect.void)),
		);
		return rows.filter((row) => row !== undefined);
	});
// Effect's child process handles cannot probe an unrelated Claude process.
function running(pid: number) {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
}

const Command = Schema.Union([
	Schema.Struct({ sid: Schema.String, action: Schema.Literal("ack"), seqs: Schema.Array(Schema.Int) }),
	Schema.Struct({ sid: Schema.String, action: Schema.Literals(["claim", "unclaim"]), topic: Schema.String }),
	Schema.Struct({ sid: Schema.String, action: Schema.Literal("mirror"), to: Schema.String, text: Schema.String }),
	Schema.Struct({
		sid: Schema.String,
		action: Schema.Literals(["post", "reply"]),
		target: Schema.String,
		text: Schema.String,
	}),
]);
const serve = Effect.fn(function* (
	store: Effect.Success<ReturnType<typeof files>>,
	socket: string,
	registryDir: string,
	mirror: boolean,
) {
	const fs = yield* FileSystem.FileSystem;
	// Bind before reading credentials. A second relay must never unlink a live socket or rotate its tokens.
	const server = yield* BunHttpServer.make({ unix: socket, gracefulShutdownTimeout: "1 second" }).pipe(
		Effect.catchCause(() => Effect.fail("Cannot bind socket. Check path length and whether a relay is running.")),
	);
	// Keep one request scope so shutdown can stop an incomplete request after the drain timeout.
	let app: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =
		Effect.succeed(HttpServerResponse.empty({ status: 503 }));
	yield* server.serve(Effect.suspend(() => app));
	yield* fs.chmod(socket, 0o600);
	const client = yield* board(store);
	const entries = registry(fs, registryDir);
	let state: State = (yield* store.exists("state.json"))
		? yield* store.read("state.json", State)
		: { cursor: (yield* client.page(undefined, 1)).cursor, sessions: [], queue: [] };
	const lock = yield* Semaphore.make(1);
	const save = Effect.fn(function* (next: State) {
		const kept = retain(next, yield* Clock.currentTimeMillis);
		yield* store.save("state.json", kept.state);
		state = kept.state;
		for (const seq of kept.dropped) yield* Console.error("Relay queue full, dropped #" + seq);
	});
	yield* save(state);
	const active = (rows: readonly Session[]) =>
		state.sessions.flatMap((s) => {
			const row = rows.find((e) => e.sid === s.sid);
			return row && live(s, row, running(s.pid)) ? [{ ...s, handle: row.handle, folder: row.folder }] : [];
		});
	const update = (s: Session) =>
		save({ ...state, sessions: [...state.sessions.filter((old) => old.sid !== s.sid), s] });
	const json = (value: unknown, status = 200) => HttpServerResponse.jsonUnsafe(value, { status });
	const handleRequest = Effect.gen(function* () {
		const req = yield* HttpServerRequest.HttpServerRequest;
		const url = new URL(req.url, "http://relay");
		const rows = yield* entries;
		if (req.method === "GET" && url.pathname === "/status")
			return json({
				cursor: state.cursor,
				handles: active(rows).map((s) => s.handle),
				queued: state.queue.length,
				mirror,
			});
		if (req.method === "GET" && url.pathname === "/next") {
			const entry = rows.find((e) => e.sid === url.searchParams.get("sid"));
			if (!entry) return json({}, 404);
			const { name: _name, ...current } = entry;
			return yield* lock.withPermit(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (state.sessions.some((s) => s.sid === current.sid && expired(s, now))) yield* save(state);
					const old = state.sessions.find((s) => s.sid === current.sid);
					if (
						!old ||
						!live(current, old, true) ||
						old.handle !== current.handle ||
						old.folder !== current.folder ||
						now - (old.lastSeen ?? 0) >= 60000
					)
						yield* update({ ...current, lastSeen: now, posted: old?.posted ?? [], claims: old?.claims ?? [] });
					return json({
						handle: current.handle,
						mirror,
						items: state.queue.filter((d) => d.sid === current.sid).slice(0, 5),
					});
				}),
			);
		}
		if (req.method !== "POST") return json({}, 404);
		const input = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(yield* req.json);
		const cmd = yield* Schema.decodeUnknownEffect(Command)({ ...input, action: url.pathname.slice(1) });
		// An accepted turn may finish after /clear. The receipt belongs to its original queue.
		if (cmd.action === "ack")
			return yield* lock
				.withPermit(Effect.suspend(() => save(ack(state, cmd.sid, cmd.seqs))))
				.pipe(Effect.as(json({ ok: true })));
		const s = active(rows).find((e) => e.sid === cmd.sid);
		if (!s) return json({}, 403);
		if ("topic" in cmd) {
			return yield* lock.withPermit(
				Effect.gen(function* () {
					const current = state.sessions.find((e) => e.sid === s.sid);
					if (!current) return json({}, 403);
					yield* update(claim(current, cmd.topic, cmd.action === "claim" ? yield* Clock.currentTimeMillis : null));
					return json({ ok: true });
				}),
			);
		}
		if (cmd.action === "mirror" && !mirror) return json({ mirrored: false });
		if (!cmd.text.trim() || looksSecret(cmd.text) || looksSecret(s.handle)) return json({}, 422);
		const meta = { sid: s.sid, session: s.handle };
		if (cmd.action === "mirror") {
			const matches = rows.filter((e) => e.sid === cmd.to || e.name === cmd.to);
			const target = matches[0];
			if (matches.length !== 1 || !target || target.sid === s.sid || !active(rows).some((e) => e.sid === target.sid))
				return json({ mirrored: false });
			yield* client.post({
				topic: "sessions",
				body: s.handle + " → " + target.handle + "\n" + cmd.text,
				meta: { ...meta, mirror: true },
			});
			return json({ mirrored: true });
		}
		if (cmd.action === "post") {
			if (looksSecret(cmd.target)) return json({}, 422);
			return json(yield* client.post({ topic: cmd.target, body: cmd.text, meta }));
		}
		const seq = Number(cmd.target);
		if (!Number.isSafeInteger(seq) || seq <= 0) return json({}, 400);
		const parent = (yield* client.page(seq - 1, 1)).items[0];
		if (parent?.seq !== seq) return json({}, 404);
		return json(yield* client.post({ topic: parent.topic, body: cmd.text, meta: { ...meta, reply_to: seq } }));
	});
	app = handleRequest.pipe(Effect.catchCause(() => Effect.succeed(json({}, 502))));
	yield* Console.log("Relay ready");
	// Board waits exclude the reader's own posts. A plain forward read also sees replies between sessions.
	const poll = Effect.gen(function* () {
		// Run expiry before reading, even on a quiet or unavailable board.
		const now = yield* Clock.currentTimeMillis;
		if (state.sessions.some((s) => expired(s, now))) yield* lock.withPermit(Effect.suspend(() => save(state)));
		const page = yield* client.page(state.cursor);
		if (page.cursor !== state.cursor) {
			yield* lock.withPermit(
				Effect.gen(function* () {
					const rows = yield* entries;
					// /clear can change the ID between plugin polls. Match the process start too,
					// and register a fresh queue without transferring any of the old session's mail.
					for (const { name: _name, ...row } of rows) {
						if (
							!state.sessions.some((s) => s.sid === row.sid) &&
							state.sessions.some((s) => s.pid === row.pid && s.started === row.started)
						)
							yield* update(row);
					}
					yield* save(
						advance(state, page.items, page.cursor, active(rows), client.family, client.routes, client.label),
					);
				}),
			);
		}
		if (page.items.length < 50) yield* Effect.sleep("2 seconds");
	});
	return yield* Effect.forever(
		poll.pipe(
			Effect.catch((e) =>
				Console.error(typeof e === "string" ? e : "Board read or state update failed. Retrying.").pipe(
					Effect.andThen(Effect.sleep("5 seconds")),
				),
			),
		),
	);
});

const main = Effect.gen(function* () {
	const home = yield* Config.String("HOME");
	const dir = yield* Config.String("CHIRP_DIR").pipe(Config.withDefault(home + "/.chirp-relay"));
	const socket = dir + "/relay.sock";
	const [cmd, target, text] = yield* (yield* Stdio.Stdio).args;
	if (cmd === "enroll" && target) return yield* enroll(yield* files(dir), target.replace(/\/$/, ""), text ?? "desktop");
	if (cmd === "serve") {
		const config = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(Config.withDefault(home + "/.claude"));
		return yield* serve(yield* files(dir), socket, config + "/sessions", target === "--mirror");
	}
	if (!cmd || !["status", "post", "reply", "claim", "unclaim"].includes(cmd))
		return yield* Effect.fail(
			"Use enroll URL [label], serve [--mirror], status, post TOPIC TEXT, reply SEQ TEXT, or (un)claim TOPIC",
		);
	const url = "http://relay/" + cmd;
	const sid = yield* Config.String("CLAUDE_CODE_SESSION_ID").pipe(Config.withDefault(""));
	const request =
		cmd === "status"
			? HttpClientRequest.get(url)
			: HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(url), { sid, target, topic: target, text });
	const client = yield* HttpClient.HttpClient;
	const options = { unix: socket, redirect: "error" as const };
	const response = yield* client.execute(request).pipe(Effect.provideService(FetchHttpClient.RequestInit, options));
	if (response.status !== 200)
		return yield* Effect.fail(
			response.status === 422 ? "Possible secret or empty text. Write refused." : "Relay HTTP " + response.status,
		);
	const result = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(yield* response.json);
	yield* Console.log(
		typeof result.seq === "number"
			? "#" + result.seq
			: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(result),
	);
});
main.pipe(
	Effect.scoped,
	Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
	Effect.tapCause((cause) => {
		if (Cause.hasInterruptsOnly(cause)) return Effect.void;
		const error = cause.reasons.find(Cause.isFailReason);
		return Console.error(
			typeof error?.error === "string"
				? error.error
				: "Relay unavailable. Check configuration, permissions, enrollment and connectivity.",
		);
	}),
	BunRuntime.runMain({ disableErrorReporting: true }),
);
