import { jsonText, on, readTransaction } from "@comms/storage/dialect";
import { Cause, Context, Deferred, Effect, Fiber, Option, Ref, Schema, type Scope, type Semaphore } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { KernelError } from "./boot-channel.ts";
import { Lifecycle, assertWriterHealthy, poisonUncertainWriter } from "./lifecycle.ts";
import { HealthProbe } from "./health-probe.ts";

class ReadFence extends Context.Service<ReadFence, number>()("comms/server/ReadFence") {}

const SnapshotGateRow = Schema.Struct({
	epoch: Schema.NullOr(Schema.String),
	moving: Schema.Int,
	sql_write: Schema.Int,
});
const SnapshotGateRows = Schema.decodeUnknownEffect(Schema.Array(SnapshotGateRow));

/** Nested readers reuse the outer snapshot; a move cannot become visible before its append. */
export const makeReadSnapshot = <RelayError, FenceError>(
	sql: SqlClient,
	epoch: string,
	mutex: Semaphore.Semaphore,
	fence: Effect.Effect<{ readonly published_through: number }, FenceError>,
	relay: Effect.Effect<void, RelayError>,
	scope: Scope.Scope,
) =>
	Effect.sync(() => {
		// Service-instance owned active read set; O(1) add/delete without per-read array copies.
		const active = new Set<Deferred.Deferred<void>>();
		const readSnapshot = <A, E, R>(read: (fence: number) => Effect.Effect<A, E, R>) =>
			Effect.gen(function* () {
				const enclosing = yield* Effect.serviceOption(ReadFence);
				if (Option.isSome(enclosing)) return yield* read(enclosing.value);
				const probe = Option.isSome(yield* Effect.serviceOption(HealthProbe));
				if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)) && !probe)
					return yield* new KernelError({ code: "input_invalid" });
				const snapshot = (afterPin: Effect.Effect<void>, checkMoving: boolean) =>
					readTransaction(
						sql,
						Effect.gen(function* () {
							if (probe) {
								yield* sql`SELECT epoch FROM kernel_writer`;
								const ceiling = (yield* fence).published_through;
								yield* afterPin;
								return {
									_tag: "Done" as const,
									value: yield* read(ceiling).pipe(Effect.provideService(ReadFence, ceiling)),
								};
							}
							// One statement pins the transaction snapshot, checks writer ownership, and detects any pending
							// topic move or raw SQL write in outbox before reading boot's fence.
							const [gate] = yield* sql`SELECT
								(SELECT epoch FROM kernel_writer WHERE singleton=1) AS epoch,
								CASE WHEN EXISTS(SELECT 1 FROM outbox WHERE shipped_at IS NULL AND ${jsonText(sql, sql("event"), "type")} IN ('topic.moved','topic.pages_moved')) THEN 1 ELSE 0 END AS moving,
								CASE WHEN EXISTS(SELECT 1 FROM outbox WHERE ${jsonText(sql, sql("event"), "type")}='sql.write') THEN 1 ELSE 0 END AS sql_write`.pipe(
								Effect.flatMap(SnapshotGateRows),
							);
							if (gate?.epoch !== epoch) return yield* new KernelError({ code: "stale_writer" });
							if (checkMoving && gate.moving === 1) return { _tag: "NeedsRelay" as const };
							const ceiling = (yield* fence).published_through;
							if (
								gate.sql_write === 1 &&
								(yield* sql`SELECT seq FROM outbox WHERE seq>${ceiling} AND ${jsonText(sql, sql("event"), "type")}='sql.write' LIMIT 1`)
									.length
							)
								return yield* new KernelError({ code: "sql_publication_pending" });
							yield* afterPin;
							return {
								_tag: "Done" as const,
								value: yield* read(ceiling).pipe(Effect.provideService(ReadFence, ceiling)),
							};
						}),
					).pipe(
						Effect.onExit((exit) =>
							exit._tag === "Failure" && Cause.hasDies(exit.cause) ? poisonUncertainWriter(exit.cause) : Effect.void,
						),
					);
				if (probe) {
					const result = yield* snapshot(Effect.void, false);
					if (result._tag === "Done") return result.value;
					return yield* Effect.die("Unexpected relay request during health probe");
				}
				const lifecycle = Option.getOrNull(yield* Effect.serviceOption(Lifecycle));
				const ownership = yield* Ref.make<"waiting" | "held" | "escalated" | "done">("waiting");
				const poison = lifecycle ? Ref.set(lifecycle.healthy, false) : Effect.void;
				// Absolute budget from invocation, including permit wait: three seconds plus one for cleanup.
				// A service-owned fiber survives caller cancellation without releasing its database ownership.
				const guard = Effect.sleep("4 seconds").pipe(
					Effect.andThen(
						Effect.gen(function* () {
							const claimed = yield* Ref.modify(
								ownership,
								(state) => [state === "held", state === "held" ? "escalated" : state] as const,
							);
							if (claimed) yield* poison;
						}),
					),
				);
				const complete = yield* Deferred.make<void>();
				const permitHeld = yield* Ref.make(false);
				const releasePermit = Ref.getAndSet(permitHeld, false).pipe(
					Effect.flatMap((held) => (held ? mutex.release(1).pipe(Effect.asVoid) : Effect.void)),
					Effect.uninterruptible,
				);
				const afterPin = on(sql, { sqlite: () => Effect.void, pg: () => releasePermit, mysql: () => releasePermit });
				const operation = Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						yield* restore(mutex.take(1));
						yield* Ref.set(permitHeld, true);
						yield* Ref.set(ownership, "held");
						active.add(complete);
						return yield* restore(
							Effect.gen(function* () {
								yield* assertWriterHealthy;
								// Remote snapshots retain their lease after admission; SQLite retains the permit too.
								const first = yield* snapshot(afterPin, true);
								if (first._tag === "Done") return first.value;
								// Ordinary versioned rows retain their published image. Path rewrites do not.
								yield* relay;
								const second = yield* snapshot(afterPin, false);
								if (second._tag === "Done") return second.value;
								return yield* Effect.die("Unexpected second relay request");
							}),
						).pipe(
							Effect.ensuring(
								Effect.gen(function* () {
									// Transaction cleanup and poisoning finish before quiesce can observe completion.
									if ((yield* Ref.getAndSet(ownership, "done")) === "escalated") yield* poison;
									active.delete(complete);
									yield* Deferred.succeed(complete, undefined);
								}),
							),
						);
					}),
				).pipe(Effect.ensuring(releasePermit));
				const interrupted = yield* Ref.make<Cause.Cause<Effect.Error<typeof operation>> | null>(null);
				return yield* Effect.acquireUseRelease(guard.pipe(Effect.forkIn(scope)), () => operation, Fiber.interrupt).pipe(
					// The timeout race awaits cleanup but discards its exit. Retain defects before returning a timeout.
					Effect.onExit((exit) => (exit._tag === "Failure" ? Ref.set(interrupted, exit.cause) : Effect.void)),
					Effect.timeoutOrElse({
						duration: "3 seconds",
						orElse: () =>
							Effect.gen(function* () {
								const cause = yield* Ref.get(interrupted);
								if (cause && !Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
								return yield* new KernelError({ code: "read_snapshot_timeout" });
							}),
					}),
					// Admission and its deadline remain cancelable even if the caller masks the whole read.
					Effect.interruptible,
				);
			});
		return {
			read: readSnapshot,
			quiesce: mutex.withPermit(Effect.suspend(() => Effect.forEach([...active], Deferred.await, { discard: true }))),
		};
	});
