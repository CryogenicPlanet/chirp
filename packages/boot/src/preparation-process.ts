import { redactHex } from "./auth-primitives.ts";
import { PreparationConfiguration } from "./keeper-configuration.ts";
import {
	Config,
	Context,
	Effect,
	Fiber,
	FileSystem,
	Layer,
	Path,
	type PlatformError,
	Ref,
	Schedule,
	Schema,
	Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { ChildError } from "./child-process.ts";

/**
 * Why Bun's install could not download a package, and from which host when Bun says so. Null for any other failure.
 * Only the host is kept: a registry URL can hold credentials.
 */
export const downloadFailure = (stderr: string): { readonly reason: string; readonly host: string | null } | null => {
	// A 404 is a wrong lockfile entry, which neither a retry nor network access fixes.
	const listed = /^error: failed to download \S+: (?!404 )([^\n]+)\n\s+(https?:\/\/\S+)$/m.exec(stderr);
	const refused = /^error: GET (https?:\/\/\S+) - (403|407|429|5\d\d)$/m.exec(stderr);
	const single = /^error: (\w+) downloading (?:tarball|package manifest) /m.exec(stderr);
	const reason = listed?.[1] ?? (refused ? `HTTP ${refused[2]}` : single?.[1]);
	if (reason === undefined) return null;
	const url = listed?.[2] ?? refused?.[1] ?? "";
	return { reason, host: URL.canParse(url) ? new URL(url).host : null };
};

/** Fixed subprocess commands; scope interruption also closes the keeper's pipe.
 * No app lifecycle scripts, inherited credentials, or editable entry in boot. */
export class PreparationProcess extends Context.Service<
	PreparationProcess,
	{
		readonly install: (workspace: string) => Effect.Effect<void, ChildError | PlatformError.PlatformError>;
		readonly build: (
			workspace: string,
			output: string,
		) => Effect.Effect<void, ChildError | PlatformError.PlatformError>;
		readonly runtime: (
			workspace: string,
			output: string,
		) => Effect.Effect<void, ChildError | PlatformError.PlatformError>;
	}
>()("comms/boot/PreparationProcess") {}

export const layer = Layer.effect(
	PreparationProcess,
	Effect.gen(function* () {
		const isolated = yield* Config.Boolean("COMMS_ISOLATED").pipe(Config.withDefault(false));
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
		const siblingEntry = yield* path.fromFileUrl(new URL(`./preparation-keeper.${extension}`, import.meta.url));
		const entry = (yield* fs.exists(siblingEntry))
			? siblingEntry
			: yield* path.fromFileUrl(new URL(`../../boot/dist/preparation-keeper.js`, import.meta.url));
		const run = (operation: "install" | "build" | "runtime", workspace: string, output: string) =>
			Effect.gen(function* () {
				const stderr = yield* Ref.make("");
				return yield* Effect.scoped(
					Effect.gen(function* () {
						const configuration = yield* Schema.encodeEffect(Schema.fromJsonString(PreparationConfiguration))({
							operation,
							workspace,
							output,
						}).pipe(Effect.orDie);
						const child = yield* spawner.spawn(
							ChildProcess.make(
								isolated ? "/usr/bin/sudo" : process.execPath,
								isolated ? ["-n", "/opt/comms/deployment/preparation-keeper"] : [entry],
								{
									env: { COMMS_PREPARATION_CONFIG: configuration },
									stdin: "pipe",
									stdout: "ignore",
									stderr: "pipe",
									forceKillAfter: "5 seconds",
								},
							),
						);
						if (isolated)
							yield* Effect.addFinalizer(() =>
								child.isRunning.pipe(
									Effect.flatMap((running) =>
										running
											? Stream.run(Stream.empty, child.stdin).pipe(Effect.interruptible, Effect.timeout("1 second"))
											: Effect.void,
									),
									Effect.ignore,
								),
							);
						const reading = yield* child.stderr.pipe(
							Stream.decodeText(),
							Stream.runForEach((chunk) => Ref.update(stderr, (value) => (value + chunk).slice(-8192))),
							Effect.forkScoped,
						);
						const code = yield* child.exitCode.pipe(
							Effect.timeoutOrElse({
								// This bounds work whose cost depends on the host and on how many dependencies
								// the installed app declares, not on chirp. A cold install of the seed app needs
								// about 60 seconds on four shared CPUs, so the former 60-second install budget
								// failed a first boot outright on smaller hosts.
								duration: "5 minutes",
								orElse: () => Effect.fail(new ChildError({ code: `preparation_${operation}_timeout` })),
							}),
						);
						// The reason can still be in the pipe when the process exits. A descendant may hold it open, so wait briefly.
						if (code !== 0) {
							yield* Fiber.join(reading).pipe(Effect.timeout("1 second"), Effect.ignore);
							return yield* new ChildError({ code: `preparation_${operation}_failed` });
						}
					}),
				).pipe(
					Effect.catchCause((cause) => {
						const reason = cause.reasons[0];
						if (cause.reasons.length !== 1 || reason?._tag !== "Fail" || !Schema.is(ChildError)(reason.error))
							return Effect.failCause(cause);
						const error = reason.error;
						return Effect.gen(function* () {
							const output = redactHex(yield* Ref.get(stderr));
							const undownloaded = error.code === "preparation_install_failed" && downloadFailure(output) !== null;
							return yield* new ChildError({
								code: undownloaded ? "preparation_download_failed" : error.code,
								stderr: output,
							});
						});
					}),
				);
			});
		return PreparationProcess.of({
			// A brief network failure should not end a first start. Packages already downloaded stay in the cache.
			install: (workspace) =>
				run("install", workspace, "").pipe(
					Effect.retry({
						while: (error) => Schema.is(ChildError)(error) && error.code === "preparation_download_failed",
						schedule: Schedule.exponential("2 seconds"),
						times: 3,
					}),
				),
			build: (workspace, output) => run("build", workspace, output),
			runtime: (workspace, output) => run("runtime", workspace, output),
		});
	}),
);
