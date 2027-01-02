import { setupCodeServer } from "./setup-code-server.ts";
import { logRedactor } from "./log-redaction.ts";
import { logEvents } from "./log-events.ts";
import { migrateAppStore } from "./app-store-layout.ts";
import { sourceReverts } from "./source-revert.ts";
import { SourceRejected } from "./source-schema.ts";
import { RecoveryRejected, recoveryIntents } from "./recovery-intents.ts";
import { clientLayer } from "@comms/storage/client";
import {
	Cause,
	Clock,
	Config,
	Context,
	DateTime,
	Deferred,
	Effect,
	FileSystem,
	Layer,
	Logger,
	Option,
	Path,
	Redacted,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import { SqlClient } from "effect/unstable/sql";
import { HttpRouter, HttpServerResponse } from "effect/unstable/http";
import { Auth, layer as authLayer } from "./auth.ts";
import { AuthError } from "./auth-error.ts";
import type { AuthConfig } from "./auth-origins.ts";
import { authErrorResponse, validateAuthConfig } from "./auth-http.ts";
import type { ApplicationSource } from "./application.ts";
import { initializeBootSchema, BootIdentityUpgradePending } from "./boot-schema.ts";
import { EditAuthority, editAuthorityActive, EditLock, EditRejected, layer as editLockLayer } from "./edit-lock.ts";
import { Generations, layer as generationsLayer } from "./generations.ts";
import { Owner, layer as ownerLayer } from "./owner.ts";
import { SourceFiles, layer as sourceLayer } from "./source-files.ts";
import { Events, layer as eventsLayer } from "./events.ts";
import { AppRecovery, layer as recoveryLayer, remoteRecovery } from "./app-recovery.ts";
import { layer as attemptsLayer, ChildAttempts } from "./child-attempts.ts";
import { cutover } from "./cutover.ts";
import { DbOps, layer as backupLayer } from "./db-ops.ts";
import { BootHttp, type RecoveryPhase } from "./boot-http.ts";
import { ingressConfiguration, seedIngressConfiguration, type IngressConfiguration } from "./ingress-configuration.ts";
import { layer as preparationLayer } from "./generation-preparation.ts";
import { layer as preparationProcessLayer } from "./preparation-process.ts";
import { makeBackupInventory } from "./backup-inventory.ts";
import { requestEvents } from "./request-events.ts";
import { proxy, publicRoute } from "./proxy.ts";
import { hasLegacyTopicMoves } from "./legacy-topic-moves.ts";
import { layer as kernelBootLayer } from "./kernel-boot.ts";
import { databaseBackup } from "./database-backup.ts";
import { headroomPolicyLayer, storageHeadroom } from "./storage-headroom.ts";
import { sampleStorageVolume } from "./storage-volume.ts";
import { makeEventStorage } from "./event-storage.ts";
import { databaseRestore } from "./database-restore.ts";
import { supervise } from "./supervisor.ts";
import { databaseConfiguration } from "./database-configuration.ts";
import { remoteRuntime } from "./remote-runtime.ts";
import { remoteDbOps } from "./remote-db-ops.ts";
import { makeRemoteAppInitializer } from "./app-kernel-initialize.ts";

export { remoteRuntime } from "./remote-runtime.ts";
export { databaseConfiguration } from "./database-configuration.ts";

type Handler = Effect.Effect<
	Effect.Success<typeof proxy>,
	Effect.Error<typeof proxy>,
	Exclude<Effect.Services<typeof proxy>, Auth | Events | BootHttp>
>;

/** Owns the listener and one scoped service graph. Recovery never withdraws authentication. */
export const boot = Effect.fn("boot")(function* (options: ApplicationSource & { readonly auth: AuthConfig }) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const isolated = yield* Config.Boolean("COMMS_ISOLATED").pipe(Config.withDefault(false));
	const configured = yield* databaseConfiguration(
		path.resolve(options.dataDirectory, "boot.db"),
		path.resolve(options.dataDirectory, isolated ? "store/comms.db" : "comms.db"),
	);
	yield* validateAuthConfig(options.auth);
	// REOPEN_SETUP is an operator recovery switch read only from boot's own environment. Child processes receive
	// explicit environments, and no settings or agent-writable surface can set it.
	const reopenSetup = Option.exists(
		yield* Config.option(Config.String("REOPEN_SETUP")),
		(value) => value === "1" || value === "true",
	);
	yield* fs.makeDirectory(options.dataDirectory, { recursive: true, mode: 0o700 });
	const initialIngress = yield* ingressConfiguration(options.dataDirectory, isolated);
	if (initialIngress.error) yield* Effect.logWarning(`Application-managed ingress disabled: ${initialIngress.error}`);
	const ingress = yield* Ref.make<IngressConfiguration>(initialIngress);
	// A brand-new board gets an explicit, operator-editable setting that serves MCP; the setting then reads as usual.
	// Failure leaves the board as an existing board without a file: off.
	const firstSeed = seedIngressConfiguration(options.dataDirectory).pipe(
		Effect.andThen(ingressConfiguration(options.dataDirectory, isolated)),
		Effect.flatMap((value) => Ref.set(ingress, value)),
		Effect.catchCause((cause) =>
			Effect.logError(
				`Could not write ${options.dataDirectory}/boot.config.json for this new board, so MCP and every other extension stay private. Write {"applicationManagedIngress":["mcp"]} there and restart boot to serve MCP.`,
				cause,
			),
		),
	);
	const configuration =
		configured._tag === "file"
			? configured
			: { ...configured, runtime: yield* remoteRuntime(configured, options.dataDirectory) };
	const remote = configuration._tag === "remote" ? configuration.runtime : undefined;
	const redact = logRedactor(
		configuration._tag === "remote"
			? [
					Redacted.value(configuration.app.url),
					Redacted.value(configuration.boot.url),
					Redacted.value(configuration.appConnection.password),
					Redacted.value(configuration.bootConnection.password),
				]
			: [],
	);
	const phase = yield* Ref.make<RecoveryPhase>({ _tag: "Recovering" });
	const restart = yield* Deferred.make<void>();
	const installed = yield* Ref.make<{ readonly handle: Handler; readonly shutdown: Effect.Effect<void> }>({
		handle: publicRoute.pipe(Effect.map((response) => response ?? authErrorResponse("boot_unavailable"))),
		shutdown: Effect.void,
	});
	const supervisor = yield* supervise(
		options,
		{ origin: options.auth.expectedOrigin, ingress, firstSeed },
		remote,
		redact,
	);
	const { child, run, fail } = supervisor;
	const initialized = Layer.effectDiscard(
		initializeBootSchema.pipe(
			Effect.andThen(
				isolated && configuration._tag === "file" ? fs.chmod(configuration.boot.filename, 0o600) : Effect.void,
			),
		),
	).pipe(
		Layer.provideMerge(
			configuration._tag === "file"
				? clientLayer(configuration.boot)
				: Layer.succeed(SqlClient.SqlClient, configuration.runtime.bootSql),
		),
	);
	const storageServices = headroomPolicyLayer.pipe(Layer.provideMerge(initialized));
	const eventServices = Layer.unwrap(
		Effect.gen(function* () {
			const headroom = yield* storageHeadroom(options.dataDirectory);
			const volume = yield* sampleStorageVolume(headroom.sample);
			yield* volume.refresh;
			yield* volume.run.pipe(Effect.forkScoped);
			const storage = yield* makeEventStorage(volume.sample);
			// Authentication and request diagnostics still append while application recovery is refused.
			yield* storage.run.pipe(Effect.forkScoped);
			return eventsLayer(
				volume.sample.pipe(
					Effect.flatMap((sample) => headroom.reserve(sample)),
					Effect.andThen(storage.admit),
				),
				redact,
			);
		}),
	).pipe(Layer.provideMerge(storageServices));
	const sourceServices = sourceLayer(options.dataDirectory).pipe(
		Layer.provideMerge(editLockLayer.pipe(Layer.provideMerge(eventServices))),
	);
	const databaseServices =
		configuration._tag === "file"
			? Layer.mergeAll(
					backupLayer(configuration.app, options.dataDirectory),
					recoveryLayer(configuration.app.filename, options.dataDirectory),
				)
			: Layer.unwrap(
					Effect.gen(function* () {
						const runtime = configuration.runtime;
						const initialize = yield* makeRemoteAppInitializer({
							appStore: configuration.app,
							bootStore: configuration.boot,
						});
						const recovery = yield* remoteRecovery({
							appStore: configuration.app,
							bootStore: configuration.boot,
							dataDirectory: options.dataDirectory,
							withStore: runtime.withStore,
							withWriter: runtime.withWriter,
							initialize,
						});
						const backups = yield* remoteDbOps({
							store: recovery.store,
							withStore: runtime.withStore,
						});
						return Layer.mergeAll(Layer.succeed(AppRecovery, recovery), Layer.succeed(DbOps, backups));
					}),
				);
	const graph = Layer.mergeAll(
		authLayer({ ...options.auth, reopenSetup }),
		generationsLayer,
		ownerLayer,
		preparationLayer(options).pipe(Layer.provide(preparationProcessLayer)),
		attemptsLayer(options.dataDirectory, configuration._tag === "remote").pipe(Layer.provide(kernelBootLayer)),
		databaseServices,
	).pipe(Layer.provideMerge(sourceServices));

	yield* Effect.gen(function* () {
		yield* setupCodeServer(options.dataDirectory).pipe(
			Effect.catchCause(() =>
				Effect.logWarning("Operator setup-code service unavailable; public authentication remains available"),
			),
		);
		const coordinator = yield* cutover(options, supervisor);
		const reverts = yield* sourceReverts;
		const restore = yield* databaseRestore(supervisor);
		const sql = yield* SqlClient.SqlClient;
		const events = yield* Events;
		const loggers = yield* logEvents(events, redact);
		const lifetime = yield* Effect.scope;
		const recoveryGate = yield* Semaphore.make(1);
		const supervised = yield* Ref.make(false);
		const recover = (authorize: Effect.Effect<void, unknown>, force = false) =>
			recoveryGate.withPermit(
				Effect.gen(function* () {
					yield* authorize;
					const state = yield* Ref.get(phase);
					if (state._tag === "Ready" && (yield* Ref.get(supervisor.current)))
						yield* coordinator.retryCleanup(authorize);
					if (
						state._tag === "Ready" &&
						(!force || ((yield* Ref.get(supervisor.current)) && (yield* recoveryIntents(sql)).count === 0))
					)
						return;
					if (state._tag === "Stopping") return yield* Effect.interrupt;
					yield* Ref.set(phase, { _tag: "Recovering" });
					const owners = yield* supervisor.operationGate
						.withPermit(
							Effect.gen(function* () {
								const intents = yield* recoveryIntents(sql);
								if (intents.count > 1) return yield* new RecoveryRejected({ code: "recovery_intents_conflict" });
								// Restore may have activated a child before a later recovery step failed.
								// Withdraw its route and prove closure before selecting any authoritative store again.
								const active = yield* Ref.get(supervisor.current);
								yield* supervisor.withdraw;
								if (active) yield* supervisor.retire(active);
								yield* supervisor.recoverClosure;
								// With no route and every prior owner closed, queued requests can safely receive unavailable.
								yield* supervisor.release;
								if (yield* hasLegacyTopicMoves(sql))
									return yield* new RecoveryRejected({ code: "topic_move_recovery_required" });
								yield* (yield* Generations).recover;
								yield* (yield* DbOps).recoverCopy;
								if (isolated && configuration._tag === "file")
									yield* migrateAppStore({
										dataDirectory: options.dataDirectory,
										filename: configuration.app.filename,
										allowMissingReady: yield* Effect.gen(function* () {
											const status = yield* (yield* AppRecovery).identityStatus;
											return status.adoption_phase === "ready";
										}).pipe(
											// A diagnostic cannot disarm repair; authoritative reservation still validates after journal recovery.
											Effect.catchTag("EventError", (error) =>
												error.code === "app_store_identity_invalid" ? Effect.succeed(false) : Effect.fail(error),
											),
										),
									});
								yield* (yield* DbOps).recoverStaging;
							}),
						)
						.pipe(Effect.exit);
					const source = owners._tag === "Failure" ? owners : yield* (yield* SourceFiles).recover.pipe(Effect.exit);
					yield* Ref.set(
						child.sourceError,
						source._tag === "Failure" ? redact(Cause.pretty<unknown>(source.cause)) : null,
					);
					const recovered =
						owners._tag === "Failure"
							? owners
							: yield* coordinator.recover.pipe(
									Effect.andThen(restore.recover),
									Effect.andThen(
										Effect.gen(function* () {
											yield* (yield* AppRecovery).reserveIdentity;
										}),
									),
									Effect.andThen(reverts.recover),
									Effect.andThen(source._tag === "Success" ? (yield* EditLock).recover : Effect.void),
									Effect.exit,
								);
					if (recovered._tag === "Failure") {
						yield* Ref.update(phase, (current): RecoveryPhase =>
							current._tag === "Stopping" ? current : { _tag: "Failed", cause: recovered.cause },
						);
						yield* Ref.set(child.sourceError, redact(Cause.pretty<unknown>(recovered.cause)));
						yield* fail(recovered.cause);
						return yield* Effect.failCause<unknown>(recovered.cause);
					}
					if ((yield* Ref.get(phase))._tag === "Stopping") return yield* Effect.interrupt;
					yield* Ref.set(phase, { _tag: "Ready" });
					if (!(yield* Ref.getAndSet(supervised, true)))
						yield* run(retryRecovery(Effect.void, true)).pipe(
							Effect.catchCause(fail),
							Effect.provideService(Logger.CurrentLoggers, loggers),
							Effect.forkIn(lifetime),
						);
				}).pipe(Effect.uninterruptible),
			);
		const recoveryContext = yield* Effect.context<Effect.Services<ReturnType<typeof recover>>>();
		const retryRecovery = (authorize: Effect.Effect<void, unknown>, force = false): Effect.Effect<void, unknown> =>
			recover(authorize, force).pipe(Effect.provideContext(recoveryContext));
		const context = Context.add(
			Context.pick(
				Auth,
				Events,
				ChildAttempts,
				Generations,
				Owner,
			)(yield* Effect.context<Auth | Events | ChildAttempts | Generations | Owner>()),
			BootHttp,
			{
				child,
				ingress,
				authConfig: options.auth,
				storeIdentity: (yield* AppRecovery).identityStatus,
				phase,
				restart: Deferred.succeed(restart, undefined).pipe(Effect.asVoid),
				requests: yield* requestEvents(events, events.writeBootBatch),
				backups: yield* makeBackupInventory,
				captures: yield* databaseBackup(supervisor),
				restores: {
					...restore,
					restore: (...args: Parameters<typeof restore.restore>) =>
						restore
							.restore(...args)
							.pipe(
								Effect.tap((result) =>
									result.status === "restored" ? retryRecovery(Effect.void, true).pipe(Effect.ignore) : Effect.void,
								),
							),
				},
				editing: {
					retryRecovery,
					reverts,
					source: yield* SourceFiles,
					lock: yield* EditLock,
					cutover: coordinator,
					// Starts now and runs uninterruptibly even if boot's scope is already closing, so a detached reload
					// always releases the operation gate it took; closing the scope then waits for it to finish.
					detach: (effect) =>
						effect.pipe(Effect.forkIn(lifetime, { startImmediately: true, uninterruptible: true }), Effect.asVoid),
					// App filesystem effects reserve first; raw journals stay outside that interval.
					withPagePublication: (effect, immediate = false) =>
						Effect.gen(function* () {
							// A grant's enclosing app request is admitted traffic; it must not wait behind a reload that drains it.
							const gate = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
								immediate
									? supervisor.operationGate
											.withPermitsIfAvailable(1)(operation)
											.pipe(
												Effect.flatMap(
													Option.match({
														onNone: () => Effect.fail(new AuthError({ code: "board_busy" })),
														onSome: Effect.succeed,
													}),
												),
											)
									: supervisor.operationGate.withPermit(operation);
							while (true) {
								const admitted = yield* gate(
									child.channelGate.withPermit(
										Effect.gen(function* () {
											if ((yield* recoveryIntents(sql)).count > 0)
												return yield* new SourceRejected({ code: "publication_pending", path: "recovery" });
											const state = yield* Ref.get(phase);
											if (state._tag !== "Ready") {
												const authority = yield* Effect.serviceOption(EditAuthority);
												if (
													state._tag !== "Failed" ||
													authority._tag !== "Some" ||
													authority.value.kind !== "human" ||
													!authority.value.repairRevert
												)
													return yield* new SourceRejected({ code: "publication_pending", path: "recovery" });
												if (!(yield* editAuthorityActive(sql, authority.value, (yield* DateTime.nowAsDate).getTime())))
													return yield* new EditRejected({ code: "authority_expired", holder: null, transitions: [] });
												if (yield* hasLegacyTopicMoves(sql))
													return yield* new RecoveryRejected({ code: "topic_move_recovery_required" });
												yield* supervisor.assertClosure;
											}
											const sequence = yield* events.state;
											if (sequence.pending_id !== null)
												return { _tag: "Waiting" as const, fence: sequence.published_through };
											return { _tag: "Published" as const, value: yield* effect };
										}),
									),
								);
								if (admitted._tag === "Published") return admitted.value;
								// Append needs the channel gate; crashed-child reconciliation needs the operation gate.
								// Release both while waiting, then recheck before capturing any source proposal.
								yield* events
									.changed(admitted.fence)
									.pipe(
										Effect.catchTag(
											"EventError",
											() => new SourceRejected({ code: "publication_pending", path: "recovery" }),
										),
									);
							}
						}),
				},
			},
		);
		// Capture services only: each request keeps its own HTTP scope, including streamed response finalizers.
		yield* Ref.set(installed, {
			handle: proxy.pipe(Effect.provideContext(Context.add(context, Logger.CurrentLoggers, loggers))),
			shutdown: supervisor.shutdown.pipe(Effect.provideContext(context), Effect.orDie),
		});
		yield* retryRecovery(Effect.void).pipe(Effect.ignore);
		return yield* Effect.never;
	}).pipe(
		Effect.provide(graph),
		Effect.catchCause((cause) =>
			Effect.gen(function* () {
				if (Cause.hasInterruptsOnly(cause)) return;
				const failure = Cause.findError(cause);
				if (failure._tag === "Success" && Schema.is(BootIdentityUpgradePending)(failure.success)) {
					const hint = failure.success.message;
					yield* Ref.update(installed, (current) => ({
						...current,
						handle: publicRoute.pipe(
							Effect.map(
								(response) =>
									response ??
									HttpServerResponse.jsonUnsafe(
										{
											error: { code: "boot_identity_upgrade_pending", message: hint, hint, retriable: false },
										},
										{ status: 409, headers: { "cache-control": "no-store" } },
									),
							),
						),
					}));
				}
				yield* Effect.logError(redact(Cause.pretty(cause)));
				yield* fail(cause);
			}),
		),
		Effect.forkScoped,
	);
	const inFlight = yield* Ref.make(0);
	const lastFinished = yield* Ref.make(0);
	const activityGen = yield* Ref.make(0);
	const reclaimPending = yield* Ref.make(false);
	const reclaimSignal = yield* Ref.make(yield* Deferred.make<void>());
	const idleReclaimMs = 10_000;
	const shrinkHeap = Effect.sync(() => {
		if (typeof Bun !== "undefined") {
			Bun.gc(true);
			Bun.shrink();
		}
	});
	yield* Effect.gen(function* () {
		while (true) {
			const next = yield* Ref.get(reclaimSignal);
			if (!(yield* Ref.get(reclaimPending)) || (yield* Ref.get(inFlight)) > 0) {
				yield* Deferred.await(next);
				continue;
			}
			const observed = yield* Ref.get(activityGen);
			const elapsed = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastFinished));
			if (elapsed < idleReclaimMs) {
				yield* Effect.sleep(idleReclaimMs - elapsed);
				continue;
			}
			if ((yield* Ref.get(inFlight)) > 0 || (yield* Ref.get(activityGen)) !== observed) continue;
			yield* Ref.set(reclaimPending, false);
			yield* shrinkHeap;
		}
	}).pipe(Effect.forkScoped);
	const trackRequest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
		Effect.acquireRelease(
			Ref.update(inFlight, (count) => count + 1),
			() =>
				Effect.gen(function* () {
					const remaining = yield* Ref.updateAndGet(inFlight, (count) => count - 1);
					if (remaining === 0) {
						yield* Ref.update(activityGen, (generation) => generation + 1);
						yield* Ref.set(lastFinished, yield* Clock.currentTimeMillis);
						yield* Ref.set(reclaimPending, true);
						const previous = yield* Ref.getAndSet(reclaimSignal, yield* Deferred.make<void>());
						yield* Deferred.succeed(previous, undefined);
					}
				}).pipe(Effect.uninterruptible),
		).pipe(Effect.andThen(effect));
	yield* HttpRouter.add(
		"*",
		"/*",
		trackRequest(Ref.get(installed).pipe(Effect.flatMap((runtime) => runtime.handle))),
	).pipe((routes) => HttpRouter.serve(routes, { disableLogger: true }), Layer.build);
	// The private publication handler and its services stay alive until all database owners close.
	yield* Effect.addFinalizer(() =>
		Ref.set(phase, { _tag: "Stopping" }).pipe(
			Effect.andThen(Ref.get(installed)),
			Effect.flatMap((runtime) => runtime.shutdown),
		),
	);
	return yield* Deferred.await(restart);
}, Effect.scoped);
