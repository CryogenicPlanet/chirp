import { Effect, FileSystem, Path, Schema } from "effect";

class InvalidExtensionEntry extends Schema.TaggedError<InvalidExtensionEntry>()("InvalidExtensionEntry", {
	path: Schema.String,
}) {
	get message() {
		return `Extension entry must be a regular file inside its snapshot: ${this.path}`;
	}
}

/** Discovery never installs dependencies or follows source symlinks. Imports remain optional failures. */
export const discoverExtensions = Effect.fn("discoverExtensions")(function* (directory: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	if (!(yield* fs.exists(directory))) return [];
	const root = yield* fs.realPath(directory);
	const bundledRuntime = !import.meta.url.endsWith(".ts");
	const runtimeManifestPath = path.join(root, ".runtime-manifest.json");
	const rawNameMap: Readonly<Record<string, string>> =
		bundledRuntime &&
		(yield* fs.exists(runtimeManifestPath)) &&
		(yield* fs.readLink(runtimeManifestPath).pipe(Effect.result))._tag === "Failure" &&
		(yield* fs.realPath(runtimeManifestPath)) === runtimeManifestPath &&
		(yield* fs.stat(runtimeManifestPath)).type === "File"
			? yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(
					yield* fs.readFileString(runtimeManifestPath),
				).pipe(Effect.catch(() => Effect.succeed<Readonly<Record<string, string>>>({})))
			: {};
	const nameMap: Record<string, string> = {};
	const usedOriginalNames = new Set<string>();
	for (const [compiled, original] of Object.entries(rawNameMap)) {
		if (
			!/^[^/\\]+\.js$/.test(compiled) ||
			!/^[^/\\]+\.(ts|js)$/.test(original) ||
			compiled === ".." ||
			original === ".." ||
			usedOriginalNames.has(original)
		)
			continue;
		usedOriginalNames.add(original);
		nameMap[compiled] = original;
	}
	const entries: {
		readonly name: string;
		readonly file: string;
		readonly core: boolean;
		readonly manifest: string | null;
	}[] = [];
	for (const name of yield* fs.readDirectory(root)) {
		if (name === "node_modules") continue;
		const absolute = path.join(root, name);
		if ((yield* fs.readLink(absolute).pipe(Effect.result))._tag === "Success") continue;
		if ((yield* fs.realPath(absolute)) !== absolute) continue;
		const info = yield* fs.stat(absolute);
		if (info.type === "File" && /\.(ts|js)$/.test(name)) {
			const original = nameMap[name] ?? name;
			entries.push({ name: original, file: absolute, core: /^core\.(ts|js)$/.test(original), manifest: null });
		} else if (info.type === "Directory") {
			const manifest = path.join(absolute, "package.json");
			if (
				(yield* fs.exists(manifest)) &&
				(yield* fs.realPath(manifest)) === manifest &&
				(yield* fs.stat(manifest)).type === "File"
			) {
				const tsEntry = path.join(absolute, "index.ts");
				const jsEntry = path.join(absolute, "index.js");
				const entryFile =
					bundledRuntime && !(yield* fs.exists(tsEntry)) && (yield* fs.exists(jsEntry)) ? jsEntry : tsEntry;
				entries.push({ name, file: entryFile, core: false, manifest });
			}
		}
	}
	return entries
		.sort((a, b) => Number(b.core) - Number(a.core) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map(({ name, file, manifest }) => ({
			name,
			path: Effect.gen(function* () {
				if (manifest !== null)
					yield* Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject))(yield* fs.readFileString(manifest));
				if ((yield* fs.realPath(file)) !== file || (yield* fs.stat(file)).type !== "File")
					return yield* new InvalidExtensionEntry({ path: file });
				return file;
			}),
		}));
});
