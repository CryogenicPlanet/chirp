import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Console, Effect, FileSystem, Path } from "effect";

interface DiscoveredExtension {
	readonly originalName: string;
	readonly outputName: string;
	readonly entry: string;
	readonly manifest: string | null;
	readonly rawSource: string;
	readonly isDirectory: boolean;
}

const regular = Effect.fn("runtimeBundler.regular")(function* (target: string) {
	const fs = yield* FileSystem.FileSystem;
	if (!(yield* fs.exists(target))) return null;
	if ((yield* fs.readLink(target).pipe(Effect.result))._tag === "Success") return null;
	if ((yield* fs.realPath(target)) !== target) return null;
	return yield* fs.stat(target);
});

const copyTree = Effect.fn("runtimeBundler.copyTree")(function* (
	from: string,
	to: string,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const info = yield* regular(from).pipe(Effect.orDie);
	if (!info) return;
	if (info.type === "File") {
		yield* fs.makeDirectory(path.dirname(to), { recursive: true }).pipe(Effect.orDie);
		yield* fs.copyFile(from, to).pipe(Effect.orDie);
	} else if (info.type === "Directory") {
		yield* fs.makeDirectory(to, { recursive: true }).pipe(Effect.orDie);
		for (const name of yield* fs.readDirectory(from).pipe(Effect.orDie)) {
			if (name === "node_modules") continue;
			yield* copyTree(path.join(from, name), path.join(to, name));
		}
	}
});

const build = (workspace: string, outdir: string, entrypoints: ReadonlyArray<string>) =>
	Effect.tryPromise(() =>
		Bun.build({
			entrypoints: [...entrypoints],
			root: workspace,
			outdir,
			target: "bun",
			splitting: true,
			minify: true,
		}),
	).pipe(
		Effect.map((result) => result.success),
		Effect.catch(() => Effect.succeed(false)),
	);

const main = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const workspaceArg = process.argv[2];
	const outputArg = process.argv[3];
	if (!workspaceArg || !outputArg) return yield* Effect.die("Expected workspace and output directory arguments");
	const workspace = yield* fs.realPath(workspaceArg);
	const output = path.resolve(outputArg);
	if (output !== path.join(workspace, "runtime")) return yield* Effect.die("Invalid runtime output directory");
	// Clear any pre-existing directory before any early fallback return so editable source cannot inject runtime/server.js.
	yield* fs.remove(output, { recursive: true, force: true });

	const serverEntry = path.join(workspace, "server.ts");
	const serverInfo = yield* regular(serverEntry);
	if (!serverInfo || serverInfo.type !== "File") return;

	const workers: string[] = [];
	for (const relative of ["kernel/sql-read-worker.ts", "ext/core/grep-worker.ts"]) {
		const candidate = path.join(workspace, relative);
		const info = yield* regular(candidate);
		if (info?.type === "File") workers.push(candidate);
	}

	const extDirectory = path.join(workspace, "ext");
	const extInfo = yield* regular(extDirectory);
	const discoveredExtensions: DiscoveredExtension[] = [];
	const rawOnlyExtManifests: Array<{ readonly name: string; readonly manifest: string }> = [];
	const seenExtOutputs = new Set<string>();
	if (extInfo?.type === "Directory") {
		for (const name of (yield* fs.readDirectory(extDirectory)).sort()) {
			if (name === "node_modules") continue;
			const absolute = path.join(extDirectory, name);
			const info = yield* regular(absolute);
			if (!info) continue;
			if (info.type === "File" && /\.(ts|js)$/.test(name)) {
				const outputName = name.replace(/\.ts$/, ".js");
				if (seenExtOutputs.has(outputName)) return;
				seenExtOutputs.add(outputName);
				discoveredExtensions.push({
					originalName: name,
					outputName,
					entry: absolute,
					manifest: null,
					rawSource: absolute,
					isDirectory: false,
				});
			} else if (info.type === "Directory") {
				const manifest = path.join(absolute, "package.json");
				const manifestInfo = yield* regular(manifest);
				if (manifestInfo?.type !== "File") continue;
				const tsEntry = path.join(absolute, "index.ts");
				const jsEntry = path.join(absolute, "index.js");
				const tsInfo = yield* regular(tsEntry);
				const jsInfo = yield* regular(jsEntry);
				if (tsInfo?.type === "File") {
					discoveredExtensions.push({
						originalName: name,
						outputName: name,
						entry: tsEntry,
						manifest,
						rawSource: absolute,
						isDirectory: true,
					});
				} else if (jsInfo?.type === "File") {
					discoveredExtensions.push({
						originalName: name,
						outputName: name,
						entry: jsEntry,
						manifest,
						rawSource: absolute,
						isDirectory: true,
					});
				} else {
					rawOnlyExtManifests.push({ name, manifest });
				}
			}
		}
	}

	const migrationsDirectory = path.join(workspace, "migrations");
	const migrationsInfo = yield* regular(migrationsDirectory);
	const migrationEntries: string[] = [];
	if (migrationsInfo?.type === "Directory") {
		const seenMigrationIds = new Set<number>();
		const seenMigrationOutputs = new Set<string>();
		for (const name of (yield* fs.readDirectory(migrationsDirectory)).sort()) {
			if (name === "README.md") continue;
			const match = /^(\d+)[_-]([^.]+)\.(ts|js|mts|mjs)$/.exec(name);
			if (!match || !match[1] || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < 1) {
				// Let raw server.ts surface the exact Migrator.MigrationError on rehearsal.
				return;
			}
			const id = Number(match[1]);
			const outputName = name.replace(/\.(ts|mts|mjs)$/, ".js");
			if (seenMigrationIds.has(id) || seenMigrationOutputs.has(outputName)) return;
			seenMigrationIds.add(id);
			seenMigrationOutputs.add(outputName);
			const absolute = path.join(migrationsDirectory, name);
			const info = yield* regular(absolute);
			if (info?.type !== "File") return;
			migrationEntries.push(absolute);
		}
	}

	const allEntries = [serverEntry, ...workers, ...discoveredExtensions.map((item) => item.entry), ...migrationEntries];
	let bundledExtensions: ReadonlyArray<DiscoveredExtension> = discoveredExtensions;
	let brokenExtensions: ReadonlyArray<DiscoveredExtension> = [];

	const combinedOk = yield* build(workspace, output, allEntries);
	if (!combinedOk) {
		yield* fs.remove(output, { recursive: true, force: true });
		const probe = path.join(workspace, ".runtime-probe");
		const serverOk = yield* build(workspace, probe, [serverEntry, ...workers, ...migrationEntries]).pipe(
			Effect.ensuring(fs.remove(probe, { recursive: true, force: true }).pipe(Effect.ignore)),
		);
		if (!serverOk) return;
		const valid: DiscoveredExtension[] = [];
		const broken: DiscoveredExtension[] = [];
		for (const item of discoveredExtensions) {
			const ok = yield* build(workspace, probe, [serverEntry, item.entry]).pipe(
				Effect.ensuring(fs.remove(probe, { recursive: true, force: true }).pipe(Effect.ignore)),
			);
			if (ok) valid.push(item);
			else broken.push(item);
		}
		const partialOk = yield* build(workspace, output, [
			serverEntry,
			...workers,
			...valid.map((item) => item.entry),
			...migrationEntries,
		]);
		if (!partialOk) {
			yield* fs.remove(output, { recursive: true, force: true });
			return;
		}
		bundledExtensions = valid;
		brokenExtensions = broken;
	}

	const comments = path.join(workspace, "page-comments.js");
	if ((yield* regular(comments))?.type === "File") {
		yield* fs.copyFile(comments, path.join(output, "page-comments.js"));
	}

	const manifestMap: Record<string, string> = {};
	for (const item of bundledExtensions) {
		if (item.isDirectory && item.manifest) {
			const targetManifest = path.join(output, "ext", item.outputName, "package.json");
			yield* fs.makeDirectory(path.dirname(targetManifest), { recursive: true });
			yield* fs.copyFile(item.manifest, targetManifest);
		} else if (!item.isDirectory && item.outputName !== item.originalName) {
			manifestMap[item.outputName] = item.originalName;
		}
	}
	for (const item of brokenExtensions) {
		yield* copyTree(item.rawSource, path.join(output, "ext", item.originalName));
	}
	for (const item of rawOnlyExtManifests) {
		const targetManifest = path.join(output, "ext", item.name, "package.json");
		yield* fs.makeDirectory(path.dirname(targetManifest), { recursive: true });
		yield* fs.copyFile(item.manifest, targetManifest);
	}
	if (Object.keys(manifestMap).length > 0) {
		yield* fs.makeDirectory(path.join(output, "ext"), { recursive: true });
		yield* fs.writeFileString(path.join(output, "ext", ".runtime-manifest.json"), JSON.stringify(manifestMap));
	}
}).pipe(Effect.provide(BunServices.layer));

main.pipe(
	Effect.tapCause((cause) => Console.error(Cause.pretty(cause))),
	BunRuntime.runMain,
);
