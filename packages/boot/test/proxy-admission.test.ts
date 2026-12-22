import { it } from "@effect/vitest";
import { Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { AuthError } from "../src/auth-error.ts";
import { admitAnonymous, admitGrant, admitQueued } from "../src/proxy-admission.ts";
import { type Destination, traffic } from "../src/traffic.ts";

const live: Destination = {
	secret: "secret",
	epoch: "current",
	host: "127.0.0.1",
	generation: 1,
	state: "live",
	port: 1,
	pid: 1,
	snapshot: "/gen/1",
	applicationManagedIngress: true,
};
const agent = { id: "family", agent: "robin", kind: "agent", label: "robin", scopes: ["write"], expiresAt: 1 } as const;
const read = { method: "GET" };
const write = { method: "POST" };
const serving = Effect.gen(function* () {
	const gate = yield* traffic;
	yield* Ref.set(gate.route, live);
	return gate;
});
const busy = { _tag: "Refused", response: { status: 503 } };

it.effect("refuses grant and anonymous writes at once while the write gate is frozen, keeping no permit", () =>
	Effect.gen(function* () {
		const gate = yield* serving;
		yield* gate.freeze;
		expect(yield* Effect.scoped(admitGrant(gate, write, agent, "current"))).toMatchObject(busy);
		expect(yield* Effect.scoped(admitAnonymous(gate, write, false))).toMatchObject(busy);
		expect(yield* Effect.scoped(admitGrant(gate, read, agent, "current"))).toMatchObject({ _tag: "Admitted" });
		expect(yield* Effect.scoped(admitAnonymous(gate, read, false))).toMatchObject({ _tag: "Admitted" });
		expect(yield* gate.state).toEqual({ frozen: true, admitted: 0, queued: 0 });
		expect(yield* gate.requests.state).toEqual({ frozen: false, admitted: 0, queued: 0 });
	}),
);

it.effect("admits a grant only to the live attempt it was validated against", () =>
	Effect.gen(function* () {
		const gate = yield* serving;
		const outcome = Effect.scoped(admitGrant(gate, read, agent, "current"));
		expect(yield* outcome).toMatchObject({ _tag: "Admitted", destination: live, identity: agent });
		for (const route of [{ ...live, epoch: "next" }, { ...live, state: "accepted" as const }, null]) {
			yield* Ref.set(gate.route, route);
			expect(yield* outcome).toMatchObject(busy);
		}
	}),
);

it.effect("rechecks ingress on the generation that was admitted, not the one that was routed", () =>
	Effect.gen(function* () {
		const gate = yield* serving;
		const switched = {
			...gate,
			requests: {
				...gate.requests,
				admitNow: Ref.set(gate.route, { ...live, applicationManagedIngress: false }).pipe(
					Effect.andThen(gate.requests.admitNow),
				),
			},
		};
		expect(yield* Effect.scoped(admitAnonymous(switched, read, false)).pipe(Effect.flip)).toMatchObject({
			code: "session_invalid",
		});
		yield* Ref.set(gate.route, live);
		expect(yield* Effect.scoped(admitAnonymous(switched, read, true))).toMatchObject({
			_tag: "Refused",
			response: { status: 401 },
		});
	}),
);

it.effect("proves the credential again after a write waits out a freeze, and only then", () =>
	Effect.gen(function* () {
		const gate = yield* serving;
		const queued = Effect.scoped(
			admitQueued(gate, write, agent, Effect.fail(new AuthError({ code: "family_revoked" }))),
		);
		expect(yield* queued).toMatchObject({ _tag: "Admitted", identity: agent });
		yield* gate.freeze;
		const waiting = yield* queued.pipe(Effect.flip, Effect.forkChild);
		yield* TestClock.adjust("1 millis");
		expect((yield* gate.state).queued).toBe(1);
		yield* gate.release;
		expect(yield* Fiber.join(waiting)).toMatchObject({ code: "family_revoked" });
		expect(yield* gate.state).toEqual({ frozen: false, admitted: 0, queued: 0 });
	}),
);
