import { CoreApi as Api } from "@comms/protocol";

import type { Api as ExtensionApi } from "../../kernel/extension-api.ts";
import { eventsHandlers } from "../../events-http.ts";
import { streamHandlers } from "../../stream-http.ts";

import { layer as bodyLayer } from "../../request-schema.ts";
import { profilesHandlers } from "./profiles-http.ts";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { refusal } from "../../conversation-request.ts";
import { topicManagementHandlers } from "./topic-management-http.ts";
import { messageHandlers } from "./message-http.ts";
import { topicHandlers } from "./topics-http.ts";
import { KernelError } from "../../kernel/boot-channel.ts";
import { Envelope } from "@comms/protocol/messages";
import { validTopic } from "./topic-path.ts";
import { waitForMessages } from "./message-wait.ts";
import { makeMessageChanges } from "./message-changes.ts";
import { markView } from "./read-view.ts";
import { topicReceipts, withSeenBy } from "./read-marks.ts";

const handlers = (extension: ExtensionApi) =>
	HttpApiBuilder.group(Api, "conversation", (handlers) =>
		Effect.gen(function* () {
			const changes = yield* makeMessageChanges;
			return handlers
				.handle("create", ({ payload, request }) =>
					refusal(
						Effect.gen(function* () {
							const ctx = yield* extension.context("write");
							return yield* ctx.messages.create(payload, request.headers["idempotency-key"]);
						}),
					),
				)
				.handle("messages", ({ query }) =>
					refusal(
						Effect.gen(function* () {
							const ctx = yield* extension.context("read");
							const limit = query.limit ?? 100,
								wait = query.wait ?? 0;
							if (
								(query.topic !== undefined && !validTopic(query.topic)) ||
								(query.newest === "1" && wait > 0) ||
								(query.before !== undefined && query.newest !== "1")
							)
								return yield* new KernelError({ code: "query_invalid" });
							// A search that neither waits nor names a cursor reads all history.
							const lookup = query.q !== undefined && query.since === undefined && wait === 0;
							const cursor =
								query.since !== undefined
									? query.since
									: query.newest === "1" || lookup
										? 0
										: (yield* ctx.publicationFence).published_through;
							const input = {
								since: cursor,
								limit,
								...(query.topic === undefined ? {} : { topic: query.topic }),
								recursive: query.recursive === "1",
								newest: query.newest === "1",
								...(query.before === undefined ? {} : { before: query.before }),
								...(query.tag === undefined ? {} : { tag: query.tag }),
								...(query.agent === undefined ? {} : { agent: query.agent }),
								...(query.q === undefined ? {} : { q: query.q }),
								...(query.mentions === undefined ? {} : { mentions: query.mentions.split(",") }),
								...(wait > 0 || query.exclude_self === "1" ? { exclude: ctx.instance } : {}),
							};
							// A newest read returns the top slice and skips everything earlier, and a search skips whatever
							// doesn't match, so marking through the highest sequence either returns would clear unread
							// messages nobody was ever shown. Each returned message is still recorded as seen.
							const view = (result: typeof Envelope.Type) =>
								Effect.gen(function* () {
									yield* markView(
										ctx,
										result.items,
										query.topic ?? "",
										query.mark !== "0" && query.topic !== undefined && query.newest !== "1" && query.q === undefined,
										query.mark !== "0",
									);
									return query.receipts === "1"
										? { ...result, items: yield* withSeenBy(ctx.db, ctx, result.items) }
										: result;
								});
							// Seed from the trusted fence: an invalid caller cursor must not poison the shared follower.
							if (wait > 0) yield* changes.register(ctx.events, (yield* ctx.publicationFence).published_through);
							const first = yield* ctx.messages.query(input);
							if (first.items.length || wait === 0) return yield* view(first);
							const deadline = (yield* DateTime.nowAsDate).getTime() + wait * 1000;
							const result = waitForMessages({
								first,
								deadline,
								changed: changes.changed,
								query: (since) => ctx.messages.query({ ...input, since }),
								view,
								drained: ctx.drained,
							});
							const encoder = new TextEncoder();
							return HttpServerResponse.stream(
								Stream.merge(
									Stream.fromEffect(result.pipe(Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Envelope))))),
									Stream.tick("10 seconds").pipe(Stream.map(() => "\n")),
									{ haltStrategy: "left" },
								).pipe(Stream.map((value) => encoder.encode(value))),
								{ contentType: "application/json" },
							);
						}),
					),
				)
				.handle("seen", ({ query }) =>
					refusal(
						Effect.gen(function* () {
							const ctx = yield* extension.context("read");
							if (!validTopic(query.topic)) return yield* new KernelError({ code: "query_invalid" });
							return yield* ctx.read(() =>
								topicReceipts(ctx.db, ctx, {
									topic: query.topic,
									recursive: query.recursive === "1",
									from: query.from ?? 0,
								}),
							);
						}),
					),
				);
		}),
	).pipe(Layer.provide(bodyLayer(131072)));
export const coreHandlers = (extension: ExtensionApi) =>
	Layer.mergeAll(
		handlers(extension),
		topicHandlers(Api, extension),
		messageHandlers(Api, extension),
		topicManagementHandlers(Api, extension),
		profilesHandlers(Api, extension),
		streamHandlers(Api, extension),
		eventsHandlers(Api, extension),
	);
