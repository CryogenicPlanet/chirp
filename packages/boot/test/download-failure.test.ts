import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Ref } from "effect";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect } from "vitest";
import { downloadFailure, layer, PreparationProcess } from "../src/preparation-process.ts";

// Captured from bun install 1.4.0.
const offline = `error: failed to download fdir@6.5.0: DNSResolveFailed
  https://registry.npmjs.org/fdir/-/fdir-6.5.0.tgz
error: failed to download yallist@3.1.1: DNSResolveFailed
  https://registry.npmjs.org/yallist/-/yallist-3.1.1.tgz`;

describe("package download failures", () => {
	it("reads the reason and host from each way Bun reports one", () => {
		expect(downloadFailure(offline)).toEqual({ reason: "DNSResolveFailed", host: "registry.npmjs.org" });
		for (const reason of ["403 Forbidden", "HTTP 4xx", "HTTP 5xx"])
			expect(downloadFailure(`error: failed to download a@1.0.0: ${reason}\n  https://npm.example/a.tgz`)).toEqual({
				reason,
				host: "npm.example",
			});
		expect(downloadFailure("error: ConnectionRefused downloading tarball is-number@7.0.0")).toEqual({
			reason: "ConnectionRefused",
			host: null,
		});
		expect(downloadFailure("error: GET https://user:secret@npm.example/a.tgz - 503")).toEqual({
			reason: "HTTP 503",
			host: "npm.example",
		});
	});

	it("leaves every other install failure alone", () => {
		for (const stderr of [
			"",
			"error: lockfile had changes, but lockfile is frozen",
			"error: GET https://registry.npmjs.org/missing.tgz - 404",
			"error: failed to download a@1.0.0: 404 Not Found\n  https://registry.npmjs.org/a.tgz",
			'sudo: The "no new privileges" flag is set',
		])
			expect(downloadFailure(stderr)).toBe(null);
	});

	/** Runs install against a fake installer that prints `stderr` and fails until attempt `succeedsOn`. */
	const install = (stderr: string, succeedsOn: number) =>
		Effect.scoped(
			Effect.gen(function* () {
				const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
				const real = yield* ChildProcessSpawner.ChildProcessSpawner;
				const attempts = yield* Ref.make(0);
				const done = yield* Ref.make(false);
				const spawner = ChildProcessSpawner.make(() =>
					Ref.updateAndGet(attempts, (n) => n + 1).pipe(
						Effect.flatMap((n) =>
							real.spawn(
								ChildProcess.make(
									"bun",
									[
										"-e",
										"console.error(process.argv[1]); process.exit(Number(process.argv[2]))",
										stderr,
										n < succeedsOn ? "1" : "0",
									],
									{ env: { PATH: process.env.PATH ?? "" }, stdin: "pipe", stdout: "ignore", stderr: "pipe" },
								),
							),
						),
					),
				);
				const commands = yield* PreparationProcess.pipe(
					Effect.provide(layer),
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				);
				const running = yield* commands.install(root).pipe(
					Effect.result,
					Effect.tap(() => Ref.set(done, true)),
					Effect.forkChild,
				);
				yield* TestClock.withLive(Effect.sleep("300 millis"));
				while (!(yield* Ref.get(done))) {
					yield* TestClock.adjust("8 seconds");
					yield* TestClock.withLive(Effect.sleep("300 millis"));
				}
				return { attempts: yield* Ref.get(attempts), result: yield* Fiber.join(running) };
			}),
		).pipe(Effect.provide(BunServices.layer));

	it.effect("retries a download that recovers", () =>
		Effect.gen(function* () {
			const run = yield* install(offline, 3);
			expect(run.result._tag).toBe("Success");
			expect(run.attempts).toBe(3);
		}),
	);

	it.effect("gives up after three retries and names the failure", () =>
		Effect.gen(function* () {
			const run = yield* install(offline, 99);
			expect(run.attempts).toBe(4);
			expect(run.result).toMatchObject({
				failure: { code: "preparation_download_failed", stderr: expect.stringContaining("DNSResolveFailed") },
			});
		}),
	);

	it.effect("does not retry an install that failed for another reason", () =>
		Effect.gen(function* () {
			const run = yield* install("error: lockfile had changes, but lockfile is frozen", 99);
			expect(run.attempts).toBe(1);
			expect(run.result).toMatchObject({ failure: { code: "preparation_install_failed" } });
		}),
	);
});
