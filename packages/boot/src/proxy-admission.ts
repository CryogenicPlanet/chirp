import { Effect, Ref } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import { AuthError } from "./auth-error.ts";
import { authErrorResponse } from "./auth-http.ts";
import type { VerifiedIdentity } from "./enrollment.ts";
import { reachesAttempt } from "./internal-channel.ts";
import type { Destination, Traffic } from "./traffic.ts";

/** Anonymous managed traffic is never queued: while the board is frozen, or an app bearer finds no live app, it is told to retry. */
const busy = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: {
				code: "board_busy",
				message: "The board is starting, reloading or restoring.",
				hint: "Retry after the Retry-After interval.",
				retriable: true,
			},
		},
		{ status: 503, headers: { "cache-control": "no-store", "retry-after": "2" } },
	);
type Arrival = { readonly method: string };
type Admission =
	| { readonly _tag: "Admitted"; readonly destination: Destination; readonly identity: VerifiedIdentity | null }
	| { readonly _tag: "Refused"; readonly response: HttpServerResponse.HttpServerResponse }
	/** No live app; the answer depends on who is asking, so the caller writes it. */
	| { readonly _tag: "Unavailable"; readonly identity: VerifiedIdentity | null };

const refused = (response: HttpServerResponse.HttpServerResponse): Admission => ({ _tag: "Refused", response });

const reads = (request: Arrival) => ["GET", "HEAD", "OPTIONS"].includes(request.method);

/** Passes the request gate, and the write gate for a mutation, without waiting; null means a freeze holds one. */
const admitNow = (traffic: Traffic, request: Arrival) =>
	Effect.gen(function* () {
		const admitted = yield* traffic.requests.admitNow;
		return admitted === null || reads(request) ? admitted : yield* traffic.admitNow;
	});

/** Grant requests are admitted without waiting; a freeze that began after the gate still refuses. */
export const admitGrant = (
	traffic: Traffic,
	request: Arrival,
	identity: VerifiedIdentity | null,
	epoch: string | undefined,
) =>
	Effect.gen(function* () {
		const admitted = yield* admitNow(traffic, request);
		// A cutover between validation and admission can switch the route to an accepted candidate; a grant
		// only ever reaches the live generation whose attempt it was validated against.
		if (!admitted?.destination || epoch === undefined || !reachesAttempt(admitted.destination, epoch))
			return refused(authErrorResponse("board_busy"));
		return { _tag: "Admitted", destination: admitted.destination, identity } satisfies Admission;
	});

/**
 * Anonymous traffic never waits in the freeze queue or the write gate, where it could crowd out signed-in
 * requests. Only a live app that accepts it is offered it; otherwise it gets the answer it would get with
 * ingress off. An application bearer belongs to the app's own clients, so it learns the app is unavailable.
 */
export const admitAnonymous = (traffic: Traffic, request: Arrival, applicationBearer: boolean) =>
	Effect.gen(function* () {
		const live = yield* Ref.get(traffic.route);
		if (!live?.applicationManagedIngress) {
			if (!applicationBearer) return yield* new AuthError({ code: "session_invalid" });
			return refused(live ? authErrorResponse("credential_required", 401) : busy());
		}
		const admitted = yield* admitNow(traffic, request);
		if (!admitted) return refused(busy());
		// The route can change between the check above and admission; recheck what was actually admitted.
		if (admitted.destination?.applicationManagedIngress)
			return { _tag: "Admitted", destination: admitted.destination, identity: null } satisfies Admission;
		if (!applicationBearer) return yield* new AuthError({ code: "session_invalid" });
		return admitted.destination
			? refused(authErrorResponse("credential_required", 401))
			: ({ _tag: "Unavailable", identity: null } satisfies Admission);
	});

/** Everyone else queues through a freeze, and proves the credential again after any wait. */
export const admitQueued = <E, R>(
	traffic: Traffic,
	request: Arrival,
	arrived: VerifiedIdentity | null,
	reauthenticate: Effect.Effect<VerifiedIdentity, E, R>,
) =>
	Effect.gen(function* () {
		const again = (waited: boolean, identity: VerifiedIdentity | null) =>
			waited && identity ? reauthenticate : Effect.succeed(identity);
		const admitted = yield* traffic.requests.awaitDestination.pipe(Effect.result);
		if (admitted._tag === "Failure") return { _tag: "Unavailable", identity: arrived } satisfies Admission;
		const identity = yield* again(admitted.success.waited, arrived);
		if (reads(request)) return settled(admitted.success.destination, identity);
		const mutation = yield* traffic.awaitDestination;
		return settled(mutation.destination, yield* again(mutation.waited, identity));
	});

const settled = (destination: Destination | null, identity: VerifiedIdentity | null): Admission =>
	destination ? { _tag: "Admitted", destination, identity } : { _tag: "Unavailable", identity };
