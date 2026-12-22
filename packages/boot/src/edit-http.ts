import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import type { Auth } from "./auth.ts";
import { AuthError } from "./auth-error.ts";
import { assertionProof, authenticate, body, humanSession } from "./auth-http.ts";
import { captureRefusal } from "./auth-primitives.ts";
import { bootRoute } from "./boot-route.ts";
import type { DatabaseRestore } from "./database-restore.ts";
import {
	authoritative,
	type EditContext,
	type Editing,
	ownership,
	recoverAfterRepair,
	requireLock,
} from "./edit-context.ts";
import { editFailure, errorResponse } from "./edit-failure.ts";
import { filesRoute } from "./edit-files-http.ts";
import { EditAuthority, EditRejected } from "./edit-lock.ts";
import { revertRoute } from "./edit-revert-http.ts";
import type { VerifiedIdentity } from "./enrollment.ts";
import { BreakLock } from "./lock-break.ts";
import { SourceResetParams } from "./source-reset-schema.ts";

export const editRoute = (
	editing: Editing,
	auth: Auth["Service"],
	identity: VerifiedIdentity,
	restore: DatabaseRestore,
) =>
	Effect.gen(function* () {
		const { request, url } = yield* bootRoute;
		const route = url.pathname.replace(/^\/api\//, "/_boot/");
		if (
			route !== "/_boot/reset" &&
			route !== "/_boot/lock" &&
			route !== "/_boot/reload" &&
			route !== "/_boot/revert" &&
			!route.startsWith("/_boot/fs/")
		)
			return null;
		if (!identity.scopes.includes("fs")) return yield* new AuthError({ code: "scope_required" });
		// A grant's enclosing app request is admitted traffic, so grant edits never wait on the operation gate.
		const held = identity.held !== undefined;
		return yield* Effect.gen(function* () {
			const writable = editing.writable;
			const repairLock =
				!writable &&
				identity.kind === "human" &&
				route === "/_boot/lock" &&
				["POST", "DELETE"].includes(request.method);
			const repairRevert =
				!writable && identity.kind === "human" && route === "/_boot/revert" && request.method === "POST";
			if (!writable && identity.kind === "human" && route === "/_boot/lock" && request.method === "GET") {
				if (url.search) return errorResponse("unsupported_query", 400);
				return HttpServerResponse.jsonUnsafe({ lock: yield* editing.lock.snapshot });
			}
			if (!writable && !repairLock && !repairRevert && (request.method !== "GET" || !route.startsWith("/_boot/fs/")))
				return errorResponse("editing_unavailable", 503);
			if (writable && !held && route === "/_boot/lock" && ["POST", "DELETE"].includes(request.method))
				yield* editing.retryRecovery(Effect.asVoid(authenticate(auth, request)));
			// Failed recovery permits committed-source diagnostics, without lock expiry or staged-overlay mutation.
			const known = writable
				? (yield* editing.lock.inspect).value
				: repairLock || repairRevert
					? yield* editing.lock.snapshot
					: null;
			const context: EditContext = { editing, auth, identity, request, url, known, repairLock, repairRevert };
			const lockResponse = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
				Effect.gen(function* () {
					const result = yield* operation.pipe(captureRefusal(Schema.is(EditRejected)));
					if (
						result._tag === "Failure" &&
						["lock_recovery_conflict", "authority_expired", "invalid_ttl"].includes(result.failure.code)
					)
						return yield* Effect.fail(result.failure);
					const recovery = repairLock
						? yield* recoverAfterRepair(context, {
								message: "Lock operation committed; recovery still needs repair.",
								hint: "Inspect /_boot/status and recovery journals before retrying.",
							})
						: undefined;
					const lock = yield* Effect.fromResult(result);
					if (repairLock) yield* humanSession(auth, request);
					return HttpServerResponse.jsonUnsafe(
						{ lock, ...(recovery ? { lock_committed: true, recovery } : {}) },
						{ status: recovery?.status === "failed" ? 503 : 200, headers: { "cache-control": "no-store" } },
					);
				});
			if (route === "/_boot/reset") {
				if (request.method !== "POST") return errorResponse("method_invalid", 405);
				if (url.pathname !== "/_boot/reset" || url.search) return errorResponse("unsupported_query", 400);
				yield* body(SourceResetParams);
				const session = yield* humanSession(auth, request);
				const proof = yield* assertionProof(request);
				return HttpServerResponse.jsonUnsafe(
					yield* authoritative(
						context,
						editing.cutover.reset((digest) => auth.authorizeSourceReset(digest, proof, session.id), identity.agent),
					),
				);
			}
			if (route === "/_boot/lock") {
				if (request.method === "DELETE" && url.search === "?break=1") {
					const input = yield* body(BreakLock);
					const session = yield* humanSession(auth, request);
					const proof = yield* assertionProof(request);
					return yield* lockResponse(authoritative(context, auth.breakLock(input, proof, session.id)));
				}
				if (url.search) return errorResponse("unsupported_query", 400);
				if (request.method === "GET") return HttpServerResponse.jsonUnsafe({ lock: known });
				if (request.method === "POST") {
					const input = yield* body(
						Schema.Struct({ ttl: Schema.optionalKey(Schema.Int), note: Schema.optionalKey(Schema.String) }),
					);
					if ((input.note?.length ?? 0) > 1000) return errorResponse("invalid_note", 400);
					return yield* lockResponse(
						authoritative(context, editing.lock.acquire(identity.id, identity.agent, input)).pipe(
							Effect.map((outcome) => outcome.value),
						),
					);
				}
				if (request.method === "DELETE")
					return yield* lockResponse(
						authoritative(context, editing.lock.release(ownership(identity, known))).pipe(
							Effect.map((outcome) => outcome.value),
						),
					);
				return errorResponse("method_invalid", 405);
			}
			if (route === "/_boot/revert") return yield* revertRoute(context, restore);
			if (
				[...url.searchParams.keys()].some(
					(key) => !["reload", "check", "release", "history", "baseVersion"].includes(key),
				)
			)
				return errorResponse("unsupported_query", 400);
			for (const key of ["reload", "check", "release"])
				if (url.searchParams.has(key) && !["0", "1"].includes(url.searchParams.get(key) ?? ""))
					return errorResponse("query_invalid", 400);
			if (route === "/_boot/reload") {
				if (url.searchParams.has("baseVersion")) return errorResponse("unsupported_query", 400);
				if (request.method !== "POST") return errorResponse("method_invalid", 405);
				yield* body(Schema.Struct({}));
				const check = url.searchParams.get("check") === "1",
					release = url.searchParams.get("release") === "1";
				if (held && check)
					return HttpServerResponse.jsonUnsafe(
						yield* authoritative(context, editing.cutover.reloadIfIdle(ownership(identity, known), { check, release })),
					);
				if (held) {
					// The cutover drains admitted traffic, including the app request that sent this one: detach it.
					yield* requireLock(identity, known);
					yield* editing.cutover.detachReload(ownership(identity, known), { release }, (reload) =>
						editing.detach(reload.pipe(Effect.provideService(EditAuthority, identity))),
					);
					return HttpServerResponse.jsonUnsafe(
						{ status: "reloading", lock: known },
						{ status: 202, headers: { "cache-control": "no-store" } },
					);
				}
				return HttpServerResponse.jsonUnsafe(
					yield* authoritative(context, editing.cutover.reload(ownership(identity, known), { check, release })),
				);
			}
			return yield* filesRoute(context, route);
		}).pipe(Effect.catchCause(editFailure));
	});
