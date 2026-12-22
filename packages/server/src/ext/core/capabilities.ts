import { HttpServerResponse } from "effect/unstable/http";
import { servePage } from "../../page-serving.ts";
import { mysqlSearchConfig } from "./mysql-search-config.ts";
import type { ExtensionCapabilities, MessageAuthor } from "../../kernel/extension-capabilities.ts";
import { markRead, markSeen } from "./read-marks.ts";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { Pages } from "./pages.ts";
import { type Mutation, WriterPermit } from "../../kernel/mutate.ts";
import { headerPrefix } from "@comms/protocol/headers";
import { isHttpMethod } from "effect/unstable/http/HttpMethod";
import { Publication } from "../../kernel/publication.ts";
import { Crypto, Deferred, Effect, FileSystem, Option, Ref, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { BootChannel, KernelError } from "../../kernel/boot-channel.ts";
import { BootGrants } from "../../kernel/boot-grants.ts";
import { MessageInput } from "@comms/protocol/messages";
import { makeMessages } from "./messages.ts";
import { topicPathDetail, validTopic } from "./topic-path.ts";
import type { Identity } from "../../kernel/identity.ts";
import { HealthProbe } from "../../kernel/health-probe.ts";
import { Lifecycle, RequestMutation } from "../../kernel/lifecycle.ts";
import { makeTopics } from "./topics.ts";
import { boardOwner } from "../../kernel/board-settings.ts";

// Mirrors boot's enrollment rule: boot reserves the board's human (packages/boot/src/owner.ts) and itself.
const authorName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const reservedAuthors: ReadonlyArray<string> = ["system", "boot"];
const authorInstance = /^[A-Za-z0-9._-]{1,128}$/;
// Boot authenticates a grant only by name; nothing the caller supplies may claim another identity or channel.
const droppedGrantHeaders: ReadonlyArray<string> = [
	"authorization",
	"cookie",
	"host",
	"forwarded",
	"x-boot-secret",
	"content-length",
	"connection",
	"transfer-encoding",
];
const grantRefusal = (field: string, hint: string) =>
	new KernelError({ code: "input_invalid", detail: { field, hint } });

/** Bind product operations to the caller; persistence stays in the shared mutation service. */
export const extensionCapabilities = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const boot = yield* BootChannel;
	const grants = yield* BootGrants;
	const publication = yield* Publication;
	const pages = yield* Pages;
	const fs = yield* FileSystem.FileSystem;
	const crypto = yield* Crypto.Crypto;
	const lifecycle = yield* Lifecycle;
	const mysql = yield* mysqlSearchConfig(sql);
	const owner = yield* boardOwner;
	const reserved = owner === null ? reservedAuthors : [...reservedAuthors, owner];
	return (
		extension: string,
		who?: Identity,
		writable = true,
		authenticatedManagedRequest = false,
	): ExtensionCapabilities => {
		const caller = who ?? { agent: "system", instance: `extension:${extension}`, request: "", kind: "agent" };
		const write = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.gen(function* () {
				if (!writable) return yield* new KernelError({ code: "scope_required" });
				// Guarded readiness owns the rollback-only transaction; the shared mutation protocol recognizes this probe.
				if (Option.isSome(yield* Effect.serviceOption(HealthProbe))) return yield* effect;
				const admitted = Option.getOrNull(yield* Effect.serviceOption(RequestMutation));
				if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
					return yield* new KernelError({ code: "input_invalid" });
				yield* Effect.acquireRelease(
					lifecycle.gate.withPermit(
						Effect.gen(function* () {
							const state = yield* Ref.get(lifecycle.state);
							if (state !== "live" && !(who && state === "accepted") && !(admitted && (yield* Ref.get(admitted))))
								return yield* new KernelError({ code: "generation_not_live" });
							yield* Ref.update(lifecycle.mutations, (count) => count + 1);
						}),
					),
					() => Ref.update(lifecycle.mutations, (count) => count - 1).pipe(Effect.andThen(lifecycle.activityChanged)),
				);
				return yield* effect;
			}).pipe(Effect.scoped, Effect.provideService(Lifecycle, lifecycle));

		const read = <A, E, R>(
			read: (fence: number) => Effect.Effect<A, E, R>,
		): Effect.Effect<A, E | KernelError | SqlError | Schema.SchemaError, R> =>
			publication.read(read).pipe(Effect.provideService(Lifecycle, lifecycle));
		const mutateAs =
			(actor: Identity) =>
			<A, E, R>(input: Effect.Effect<A, E, R> | Omit<Mutation<A, E, R>, "guard">) =>
				write(
					Effect.gen(function* () {
						if (Effect.isEffect(input)) return yield* publication.change(input);
						if ("guard" in input) return yield* new KernelError({ code: "input_invalid" });
						if (
							input.idempotency &&
							(input.idempotency.instance !== actor.instance || input.idempotency.scope !== undefined)
						)
							return yield* new KernelError({ code: "input_invalid" });
						return yield* publication.mutate({
							...(input.idempotency ? { idempotency: input.idempotency } : {}),
							body: (reserve) =>
								input
									.body(reserve)
									.pipe(
										Effect.flatMap((result) =>
											result.events.some(
												(event) =>
													event.actor !== actor.agent ||
													event.instance !== actor.instance ||
													event.request_id !== actor.request ||
													event.generation !== boot.generation,
											)
												? Effect.fail(new KernelError({ code: "input_invalid" }))
												: Effect.succeed(result),
										),
									),
						});
					}),
				);
		const mutate = mutateAs(caller);
		const messages = makeMessages(sql, { read, mutate }, boot, crypto, mysql);
		// A signed-in caller already names the author; only system-authority contexts may attribute a post or a view.
		const attributed = (author: MessageAuthor): Effect.Effect<Identity, KernelError> => {
			if (
				who ||
				authenticatedManagedRequest ||
				reserved.includes(author.agent) ||
				!authorName.test(author.agent) ||
				!authorInstance.test(author.instance) ||
				(author.label !== undefined && !authorName.test(author.label))
			)
				return Effect.fail(
					new KernelError({
						code: "input_invalid",
						detail: {
							field: "author",
							hint: "Name an author only without a signed-in caller, using an unreserved lowercase agent name of at most 64 characters.",
						},
					}),
				);
			const composed = `extension:${extension}:${author.instance}`;
			if (composed.length > 256)
				return Effect.fail(
					new KernelError({
						code: "input_invalid",
						detail: {
							field: "author",
							hint: `The composed instance extension:${extension}:${author.instance} exceeds the 256-character storage limit.`,
						},
					}),
				);
			return Effect.succeed({
				agent: author.agent,
				instance: composed,
				request: "",
				kind: "agent",
				...(author.label === undefined ? {} : { label: author.label }),
			});
		};
		const createAs = (input: typeof MessageInput.Type, key: string | undefined, author: MessageAuthor) =>
			Effect.gen(function* () {
				const actor = yield* attributed(author);
				const normalized = { topic: input.topic, body: input.body, tags: input.tags ?? [], meta: input.meta ?? {} };
				const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(MessageInput))(normalized);
				const inputWithAuthor = JSON.stringify({ input: encoded, agent: author.agent });
				return yield* makeMessages(sql, { read, mutate: mutateAs(actor) }, boot, crypto, mysql).create(
					actor,
					input,
					key,
					inputWithAuthor,
				);
			});
		// Viewing with read scope records only this context's reader, and never an unpublished sequence.
		const seenAs = (seqs: ReadonlyArray<number>, author?: MessageAuthor) =>
			lifecycle.gate
				.withPermit(
					Effect.gen(function* () {
						// A system context has no reader to record unless it names the one it relays for.
						const reader = author ? yield* attributed(author) : who;
						if (!reader || seqs.length === 0) return;
						const state = yield* Ref.get(lifecycle.state);
						if (state !== "live" && state !== "accepted") return;
						if (seqs.some((seq) => !Number.isSafeInteger(seq) || seq < 1))
							return yield* new KernelError({
								code: "input_invalid",
								detail: { field: "seqs", hint: "Each seq must be a positive message sequence." },
							});
						if (Math.max(...seqs) > (yield* publication.fence).published_through)
							return yield* new KernelError({ code: "cursor_ahead" });
						yield* markSeen(sql, publication.mutate, reader, seqs);
					}),
				)
				.pipe(Effect.provideService(Lifecycle, lifecycle));
		const topics = makeTopics(sql, read, pages);
		// Boot decides liveness: it admits grant calls only from the attempt its public route serves.
		// A detached reload drains this request before its cutover, so the context that started one must return
		// rather than poll: every later grant call here would hold the freeze until its deadline.
		const reloadDetached = Ref.makeUnsafe(false);
		const agentGrants: ExtensionCapabilities["agentGrants"] = {
			request: (input) =>
				writable ? grants.request({ extension, ...input }) : Effect.fail(new KernelError({ code: "scope_required" })),
			collect: (id) => grants.collect(id, extension),
			fetch: (family, path, init = {}) =>
				Effect.gen(function* () {
					// Boot may need the writer this transaction or permit holds, so the call could never finish.
					if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)) || (yield* WriterPermit))
						return yield* grantRefusal(
							"agentGrants.fetch",
							"Call the board through a grant outside ctx.mutate and ctx.read.",
						);
					if (yield* Ref.get(reloadDetached)) return yield* new KernelError({ code: "reload_detached" });
					const method = (init.method ?? "GET").toUpperCase();
					if (!isHttpMethod(method))
						return yield* grantRefusal("method", "Use an HTTP method such as GET, POST, PUT, PATCH or DELETE.");
					if (!writable && !["GET", "HEAD", "OPTIONS"].includes(method))
						return yield* new KernelError({ code: "scope_required" });
					if (init.body !== undefined && (method === "GET" || method === "HEAD"))
						return yield* grantRefusal("body", "Send a body only with a method that accepts one, such as POST or PUT.");
					if (path.length > 8192 || !/^\/(?!\/)[\x21-\x5b\x5d-\x7e]*$/.test(path))
						return yield* grantRefusal(
							"path",
							"Name a board path starting with a single /, such as /api/messages, without spaces or backslashes.",
						);
					const headers = Object.fromEntries(
						Object.entries(init.headers ?? {})
							.map(([name, value]): readonly [string, string] => [name.toLowerCase(), value])
							.filter(
								([name]) =>
									!droppedGrantHeaders.includes(name) &&
									!name.startsWith(headerPrefix) &&
									!name.startsWith("x-forwarded-"),
							),
					);
					const target = new URL(path, "http://board.invalid");
					const reload = method === "POST" && target.pathname === "/api/reload";
					const response = yield* grants.fetch(family, extension, path, {
						method,
						headers,
						// A grant's check=1 rehearsal runs inline: preparation, dependencies, a database copy and health.
						deadline: reload && target.searchParams.get("check") === "1" ? 180_000 : 60_000,
						...(init.body === undefined
							? {}
							: { body: typeof init.body === "string" ? new TextEncoder().encode(init.body) : init.body }),
					});
					if (reload && response.status === 202) yield* Ref.set(reloadDetached, true);
					return response;
				}),
		};
		return {
			agentGrants,
			pages: {
				serve: (request, options) =>
					servePage(request, options, pages, read, fs).pipe(Effect.map(HttpServerResponse.toWeb)),
			},
			generation: boot.generation,
			events: { query: boot.events, changed: boot.changed },
			drained: Deferred.await(lifecycle.drained),
			mutate,
			read,
			messages: {
				query: (input: Parameters<typeof messages.list>[0]) =>
					messages.list(input).pipe(Effect.provideService(Lifecycle, lifecycle)),
				create: (input: typeof MessageInput.Type, key?: string, author?: MessageAuthor) =>
					author ? createAs(input, key, author) : messages.create(caller, input, key),
				markSeen: seenAs,
			},
			topics: {
				read: (path: string, options: { readonly depth?: number; readonly archived?: boolean } = {}) =>
					topics
						.detail(caller, path, options.depth, options.archived)
						.pipe(Effect.provideService(Lifecycle, lifecycle)),
				meta: (path: string, meta: Schema.JsonObject, key?: string) => messages.topic(caller, path, { meta }, key),
				// Viewing with read scope may mark only this context's instance, and never an unpublished sequence.
				markRead: (path: string, seq: number) =>
					lifecycle.gate
						.withPermit(
							Effect.gen(function* () {
								if (path === "") return;
								const state = yield* Ref.get(lifecycle.state);
								if (state !== "live" && state !== "accepted") return;
								if (!validTopic(path))
									return yield* new KernelError({ code: "input_invalid", detail: topicPathDetail("path") });
								if (!Number.isSafeInteger(seq) || seq < 0)
									return yield* new KernelError({
										code: "input_invalid",
										detail: {
											field: "seq",
											hint: "seq must be a nonnegative integer no higher than the publication fence.",
										},
									});
								if (seq > (yield* publication.fence).published_through)
									return yield* new KernelError({ code: "cursor_ahead" });
								yield* markRead(sql, publication.mutate, caller, { topic: path, seq });
							}),
						)
						.pipe(Effect.provideService(Lifecycle, lifecycle)),
			},
			emit: <E = never>(type: string, payload: Schema.JsonObject, change?: (seq: number) => Effect.Effect<void, E>) =>
				write(
					Effect.gen(function* () {
						const transaction = Buffer.from(yield* crypto.randomBytes(16)).toString("hex");
						return yield* publication
							.recordEvent(
								{
									transaction,
									type,
									level: "info",
									payload,
									actor: caller.agent,
									instance: caller.instance,
									request: caller.request,
								},
								change,
							)
							.pipe(Effect.provideService(Lifecycle, lifecycle), Effect.provideService(Crypto.Crypto, crypto));
					}),
				),
		};
	};
});
