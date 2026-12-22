import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import { AuthError } from "./auth-error.ts";
import { assertionProof, authenticate, body, humanSession } from "./auth-http.ts";
import { databaseRestoreResponse } from "./database-restore-http.ts";
import type { DatabaseRestore } from "./database-restore.ts";
import { authoritative, type EditContext, ownership, recoverAfterRepair, requireLock } from "./edit-context.ts";
import { editFailure, errorResponse } from "./edit-failure.ts";
import { SourceRejected } from "./source-schema.ts";

/** Undo of source, pages or a whole generation. Only a generation with its database needs a fresh assertion. */
export const revertRoute = (context: EditContext, restore: DatabaseRestore) =>
	Effect.gen(function* () {
		const { editing, auth, identity, request, url, known, repairRevert } = context;
		if (request.method !== "POST") return errorResponse("method_invalid", 405);
		if (url.search) return errorResponse("unsupported_query", 400);
		const input = yield* body(
			Schema.Struct({
				path: Schema.optionalKey(Schema.String),
				batch: Schema.optionalKey(Schema.String),
				version: Schema.optionalKey(Schema.Int),
				generation: Schema.optionalKey(Schema.Int),
				withDb: Schema.optionalKey(Schema.Boolean),
			}),
		);
		if (input.withDb === true) {
			if (
				input.generation === undefined ||
				!Number.isSafeInteger(input.generation) ||
				input.generation < 1 ||
				input.path !== undefined ||
				input.batch !== undefined ||
				input.version !== undefined
			)
				return errorResponse("revert_selection_invalid", 400);
			const session = yield* humanSession(auth, request);
			const proof = yield* assertionProof(request);
			const key = request.headers["idempotency-key"];
			return yield* databaseRestoreResponse(
				restore,
				{ generation: input.generation, withDb: true, ...(key === undefined ? {} : { idempotency_key: key }) },
				proof,
				session.id,
			);
		}
		if (
			[input.path, input.batch, input.version, input.generation].filter((value) => value !== undefined).length > 1 ||
			input.path === "" ||
			input.batch === "" ||
			(input.version !== undefined && input.version < 1) ||
			(input.generation !== undefined && (!Number.isSafeInteger(input.generation) || input.generation < 1))
		)
			return errorResponse("revert_selection_invalid", 400);
		const key = request.headers["idempotency-key"];
		if (key !== undefined && !/^[\x20-\x7e]{1,128}$/.test(key)) return errorResponse("idempotency_key_invalid", 400);
		const perform = (revertRequest?: string) =>
			Effect.gen(function* () {
				const currentLock =
					revertRequest === undefined
						? known
						: repairRevert
							? yield* editing.lock.snapshot
							: (yield* editing.lock.inspect).value;
				if (identity.kind === "human" && !(yield* editing.source.undoTargetsPages(input)))
					return HttpServerResponse.jsonUnsafe(
						yield* authoritative(
							context,
							editing.cutover.revertHuman(
								input,
								identity,
								currentLock?.id,
								Effect.asVoid(humanSession(auth, request)),
								revertRequest,
							),
						),
					);
				if (input.generation === undefined && (yield* editing.source.undoTargetsPages(input)))
					return yield* authoritative(
						context,
						editing.withPagePublication(
							Effect.acquireUseRelease(
								editing.source.preparePageUndo(identity.agent, input),
								(id) =>
									Effect.gen(function* () {
										if (id === null) return yield* new SourceRejected({ code: "batch_missing", path: "pages" });
										yield* editing.source.publishWithAcceptance(
											id,
											revertRequest === undefined ? Effect.void : editing.reverts.bindPage(revertRequest, id),
										);
										return HttpServerResponse.jsonUnsafe({ published: true, batch: id });
									}),
								(id) => (id === null ? Effect.void : editing.source.discard(id).pipe(Effect.ignore)),
							),
						),
					);
				yield* requireLock(identity, currentLock);
				return HttpServerResponse.jsonUnsafe(
					yield* authoritative(
						context,
						editing.cutover.reload(ownership(identity, currentLock), {
							undo: input,
							...(revertRequest === undefined ? {} : { revertRequest }),
						}),
					),
				);
			});
		const completeRepair = <E, R>(operation: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
			operation.pipe(
				Effect.flatMap((response) =>
					Effect.gen(function* () {
						if (!repairRevert || response.status >= 400 || response.body._tag !== "Uint8Array") return response;
						const result = yield* Schema.decodeEffect(
							Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
						)(new TextDecoder().decode(response.body.body));
						if (result.status !== "live" && result.published !== true) return response;
						const recovery = yield* recoverAfterRepair(context, {
							message: "Source revert committed; recovery still needs repair.",
							hint: "Inspect /_boot/status and recovery journals; do not repeat the revert with a new key.",
						});
						yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							{ ...result, revert_committed: true, recovery },
							{ headers: { "cache-control": "no-store" } },
						);
					}),
				),
			);
		if (key === undefined) return yield* completeRepair(perform());
		const selector = yield* Schema.encodeEffect(
			Schema.fromJsonString(
				Schema.Struct({
					path: Schema.NullOr(Schema.String),
					batch: Schema.NullOr(Schema.String),
					version: Schema.NullOr(Schema.Int),
					generation: Schema.NullOr(Schema.Int),
				}),
			),
		)({
			path: input.path ?? null,
			batch: input.batch ?? null,
			version: input.version ?? null,
			generation: input.generation ?? null,
		});
		return yield* completeRepair(
			editing.reverts.run(
				{ family: identity.id, key },
				selector,
				Effect.gen(function* () {
					const current = yield* authenticate(auth, request);
					if (!current.scopes.includes("fs")) return yield* new AuthError({ code: "scope_required" });
				}),
				(id) => perform(id).pipe(Effect.catchCause(editFailure)),
			),
		);
	});
