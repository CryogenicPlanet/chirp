import { Console, Crypto, Effect, FileSystem, Schema, Semaphore } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest as Request } from "effect/unstable/http";
import { Message } from "./route.ts";

const Config = Schema.Struct({ routes: Schema.Record(Schema.String, Schema.String) });
const Pair = Schema.Struct({
	access: Schema.String,
	refresh: Schema.String,
	family: Schema.String,
	label: Schema.String,
	agent: Schema.Literal("claude"),
});
const Tokens = Schema.Struct({ ...Pair.fields, origin: Schema.String, key: Schema.String });
const Enrollment = Schema.Struct({ id: Schema.String, device_secret: Schema.String, user_code: Schema.String });
const Page = Schema.Struct({ items: Schema.Array(Message), cursor: Schema.Int });

export const files = Effect.fn(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	const crypto = yield* Crypto.Crypto;
	yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
	if (((yield* fs.stat(dir)).mode & 0o777) !== 0o700)
		return yield* Effect.fail("Use a dedicated directory with mode 0700");
	const read = <S extends Schema.Top>(name: string, schema: S) =>
		Effect.gen(function* () {
			const file = dir + "/" + name;
			if (((yield* fs.stat(file)).mode & 0o777) !== 0o600) return yield* Effect.fail("Relay files require mode 0600");
			return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(yield* fs.readFileString(file));
		});
	const save = Effect.fn(function* (name: string, value: unknown) {
		const tmp = dir + "/" + (yield* crypto.randomUUIDv4);
		yield* fs.writeFileString(tmp, yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value), {
			mode: 0o600,
			flag: "wx",
		});
		yield* fs.rename(tmp, dir + "/" + name);
	});
	return { read, save, exists: (name: string) => fs.exists(dir + "/" + name), uuid: crypto.randomUUIDv4 };
});
type Files = Effect.Success<ReturnType<typeof files>>;

function validOrigin(input: string) {
	const url = new URL(input);
	return (
		url.origin === input &&
		(url.protocol === "https:" ||
			(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
	);
}
// Let shutdown cancel a stalled board request without interrupting state or token writes.
const transport = Effect.gen(function* () {
	const client = yield* HttpClient.HttpClient;
	return (url: string, body?: unknown, headers: Record<string, string> = {}) =>
		Effect.gen(function* () {
			const req = body === undefined ? Request.get(url) : Request.bodyJsonUnsafe(Request.post(url), body);
			const response = yield* client
				.execute(Request.setHeaders(req, headers))
				.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
			return { status: response.status, data: yield* response.json };
		}).pipe(Effect.timeout("40 seconds"), Effect.interruptible);
});
const check = ({ status, data }: { status: number; data: unknown }) =>
	status === 200 ? Effect.succeed(data) : Effect.fail("Board HTTP " + status);
export const enroll = Effect.fn(function* (store: Files, origin: string, host: string) {
	if (!validOrigin(origin)) return yield* Effect.fail("Use an HTTPS origin without a path, or loopback HTTP");
	if ((yield* store.exists("tokens.json")) || (yield* store.exists("state.json")))
		return yield* Effect.fail("Already enrolled. Use a fresh directory for another enrollment");
	const send = yield* transport;
	const url = origin + "/auth/enroll";
	const request = yield* send(url, { name: "claude", kind: "claude", host }).pipe(
		Effect.flatMap(check),
		Effect.flatMap(Schema.decodeUnknownEffect(Enrollment)),
	);
	if (!/^e_[\w-]{43}$/.test(request.id) || !/^[A-F0-9]{6}$/.test(request.user_code))
		return yield* Effect.fail("Invalid approval response");
	yield* Console.log(
		origin + "/approve/" + request.id + "  Match code " + request.user_code + " and approve read and write.",
	);
	while (true) {
		const result = yield* send(url + "/" + request.id + "?wait=25", { device_secret: request.device_secret });
		if (result.status === 202) continue;
		const pair = yield* Schema.decodeUnknownEffect(Pair)(yield* check(result));
		yield* store.save("config.json", { routes: {} });
		yield* store.save("tokens.json", { ...pair, origin, key: yield* store.uuid });
		return yield* Console.log("Enrolled");
	}
});

export const board = Effect.fn(function* (store: Files) {
	const { routes } = yield* store.read("config.json", Config);
	let tokens = yield* store.read("tokens.json", Tokens);
	const { origin } = tokens;
	if (!validOrigin(origin)) return yield* Effect.fail("Invalid board origin");
	const send = yield* transport;
	const lock = yield* Semaphore.make(1);
	const api = Effect.fn(function* (path: string, body?: unknown) {
		const access = tokens.access;
		const key = yield* store.uuid;
		const call = () =>
			send(origin + path, body, {
				authorization: "Bearer " + tokens.access,
				...(body ? { "idempotency-key": key } : {}),
			});
		const result = yield* call();
		if (
			result.status !== 401 ||
			!Schema.is(Schema.Struct({ error: Schema.Struct({ code: Schema.Literal("token_expired") }) }))(result.data)
		)
			return yield* check(result);
		// A retry after a lost refresh response must use the predecessor's original key.
		yield* lock.withPermit(
			Effect.gen(function* () {
				if (tokens.access !== access) return;
				const pair = yield* send(
					origin + "/auth/refresh",
					{ refresh: tokens.refresh },
					{ "idempotency-key": tokens.key },
				).pipe(Effect.flatMap(check), Effect.flatMap(Schema.decodeUnknownEffect(Pair)));
				const next = { ...pair, origin, key: yield* store.uuid };
				yield* store.save("tokens.json", next);
				tokens = next;
			}),
		);
		return yield* check(yield* call());
	});
	const page = (since?: number, limit = 50) =>
		api("/api/messages?mark=0&limit=" + limit + (since === undefined ? "&newest=1" : "&since=" + since)).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Page)),
		);
	return {
		family: tokens.family,
		label: tokens.label,
		routes,
		page,
		post: (body: unknown) =>
			api("/api/messages", body).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ seq: Schema.Int })))),
	};
});
