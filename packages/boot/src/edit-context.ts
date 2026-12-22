import { Cause, Effect, type Schema } from "effect";
import type { HttpServerRequest } from "effect/unstable/http";
import type { SqlError } from "effect/unstable/sql/SqlError";
import type { Auth } from "./auth.ts";
import type { AuthError } from "./auth-error.ts";
import { authenticate, humanSession } from "./auth-http.ts";
import type { ChildError } from "./child-process.ts";
import type { Cutover } from "./cutover.ts";
import { EditAuthority, type EditLock, EditRejected, type Lock, type Ownership } from "./edit-lock.ts";
import type { VerifiedIdentity } from "./enrollment.ts";
import type { RecoveryRejected } from "./recovery-intents.ts";
import type { SourceFiles } from "./source-files.ts";
import type { SourceReverts } from "./source-revert.ts";
import type { SourceRejected } from "./source-schema.ts";

export interface Editing {
	readonly writable: boolean;
	readonly retryRecovery: (authorize: Effect.Effect<void, unknown>) => Effect.Effect<void, unknown>;
	readonly reverts: SourceReverts;
	readonly source: SourceFiles["Service"];
	readonly lock: EditLock["Service"];
	readonly cutover: Cutover;
	/** With `immediate`, a busy operation gate refuses with board_busy instead of queuing. */
	readonly withPagePublication: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
		immediate?: boolean,
	) => Effect.Effect<
		A,
		E | SourceRejected | EditRejected | ChildError | RecoveryRejected | SqlError | Schema.SchemaError | AuthError,
		R
	>;
	/** Runs work in boot's lifetime rather than the request's. */
	readonly detach: <R>(effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>;
}

type HeldLock = typeof Lock.Type;

/** One authorized edit request. `known` is the lock read before the operation; null also covers a read while recovery has failed. */
export interface EditContext {
	readonly editing: Editing;
	readonly auth: Auth["Service"];
	readonly identity: VerifiedIdentity;
	readonly request: HttpServerRequest.HttpServerRequest;
	readonly url: URL;
	readonly known: HeldLock | null;
	/** While recovery has failed, a human may still repair through the lock or a source revert. */
	readonly repairLock: boolean;
	readonly repairRevert: boolean;
}

export const ownership = (identity: VerifiedIdentity, lock: HeldLock | null): Ownership => ({
	id: lock?.id ?? "",
	family: identity.id,
});

/** Refuses unless this identity holds the edit lock. */
export const requireLock = (identity: VerifiedIdentity, lock: HeldLock | null) =>
	Effect.gen(function* () {
		if (!lock) return yield* new EditRejected({ code: "lock_required", holder: null, transitions: [] });
		if (lock.holder_family !== identity.id)
			return yield* new EditRejected({ code: "locked", holder: lock, transitions: [] });
		return lock;
	});

/** Re-authenticates, then runs the operation under that authority; the lock rechecks it in its own transaction. */
export const authoritative = <A, E, R>(context: EditContext, operation: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const current = yield* authenticate(context.auth, context.request);
		return yield* operation.pipe(
			Effect.provideService(EditAuthority, {
				...current,
				...(context.repairLock ? { repairLock: true } : {}),
				...(context.repairRevert ? { repairRevert: true } : {}),
			}),
		);
	});

/** Retries recovery after a committed repair. Its failure is reported beside the commit, never instead of it. */
export const recoverAfterRepair = (
	{ editing, auth, request }: EditContext,
	failure: { readonly message: string; readonly hint: string },
) =>
	editing.retryRecovery(Effect.asVoid(humanSession(auth, request))).pipe(
		Effect.as({ status: "ready" as const }),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.failCause(cause)
				: Effect.succeed({
						status: "failed" as const,
						error: { code: "recovery_failed", ...failure, retriable: false },
					}),
		),
	);
