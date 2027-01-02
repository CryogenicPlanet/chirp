import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { boardRecovery } from "./board-recovery.ts";
import { failure, identity } from "./conversation-request.ts";

import { htmlHeaders } from "./html-headers.ts";

const boardHeaders = Object.freeze({
	...htmlHeaders,
	"content-security-policy": `${htmlHeaders["content-security-policy"]}; manifest-src 'self'`,
});
const assetHeaders = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff" });

const publicPaths: readonly string[] = [
	"/onboarding",
	"/assets/board.js",
	"/assets/style.css",
	"/assets/schibsted-grotesk-latin.woff2",
	"/assets/schibsted-grotesk-latin-ext.woff2",
	"/assets/schibsted-grotesk-italic-latin.woff2",
	"/assets/pixelify-sans-latin.woff2",
	"/assets/jetbrains-mono-latin.woff2",
];

interface CachedBoardAsset {
	readonly mtimeMs: number;
	readonly size: number;
	readonly bytes: number;
	readonly contentType: string;
	readonly raw: Uint8Array;
	readonly gzip: Uint8Array | null;
}

const maxCachedFileBytes = 2 * 1024 * 1024;
const maxTotalCachedBytes = 4 * 1024 * 1024;

const boardContentType = (
	filename: string,
): { readonly contentType: string; readonly compressible: boolean } | null => {
	if (filename.endsWith(".html")) return { contentType: "text/html; charset=utf-8", compressible: true };
	if (filename.endsWith(".js")) return { contentType: "text/javascript; charset=utf-8", compressible: true };
	if (filename.endsWith(".css")) return { contentType: "text/css; charset=utf-8", compressible: true };
	if (filename.endsWith(".woff2")) return { contentType: "font/woff2", compressible: false };
	if (filename.endsWith(".svg")) return { contentType: "image/svg+xml", compressible: true };
	if (filename.endsWith(".json")) return { contentType: "application/json; charset=utf-8", compressible: true };
	if (filename.endsWith(".png")) return { contentType: "image/png", compressible: false };
	if (filename.endsWith(".ico")) return { contentType: "image/x-icon", compressible: false };
	return null;
};

const acceptsGzip = (header: string | undefined): boolean => {
	if (header === undefined || !header.toLowerCase().includes("gzip")) return false;
	for (const part of header.toLowerCase().split(",")) {
		const [encoding, ...params] = part.split(";").map((item) => item.trim());
		if (encoding !== "gzip") continue;
		const qParam = params.find((param) => param.startsWith("q="));
		if (qParam === undefined) return true;
		const q = Number(qParam.slice(2));
		return Number.isFinite(q) && q > 0;
	}
	return false;
};

/** Only built board files adjacent to this generation are served; never the editable tree. */
const board = (directory: string, cache: Map<string, CachedBoardAsset>, budget: { totalBytes: number }) =>
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const pathname = new URL(request.url, "http://localhost").pathname;
		// The public shell, its two fixed build assets and the brand's font files contain no board data. Every other
		// path stays private.
		if (!publicPaths.includes(pathname)) yield* identity("read");
		const asset = pathname.startsWith("/assets/");
		const name = asset
			? yield* Effect.try(() => decodeURIComponent(pathname.slice(1))).pipe(Effect.orElseSucceed(() => ""))
			: "index.html";
		const parts = name.split("/");
		if (
			parts.some(
				(part) =>
					!part ||
					part.startsWith(".") ||
					part.includes("\\") ||
					part.includes(":") ||
					part.split("").some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
			)
		)
			return HttpServerResponse.empty({ status: 404 });
		const unavailable = () =>
			asset
				? HttpServerResponse.empty({ status: 404 })
				: HttpServerResponse.text(boardRecovery, {
						contentType: "text/html; charset=utf-8",
						status: 503,
						headers: boardHeaders,
					});
		const baseHeaders = asset ? assetHeaders : boardHeaders;
		const candidate = path.join(directory, ...parts);
		const existing = cache.get(candidate);
		if (existing !== undefined) {
			const info = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => null));
			if (info !== null && info.type === "File") {
				const mtimeMs = Option.map(info.mtime, (date) => date.getTime()).pipe(Option.getOrElse(() => -1));
				if (existing.mtimeMs === mtimeMs && existing.size === Number(info.size)) {
					const useGzip = existing.gzip !== null && acceptsGzip(request.headers["accept-encoding"]);
					return HttpServerResponse.uint8Array(useGzip && existing.gzip !== null ? existing.gzip : existing.raw, {
						contentType: existing.contentType,
						headers: useGzip
							? { ...baseHeaders, "content-encoding": "gzip", vary: "Accept-Encoding" }
							: existing.gzip !== null
								? { ...baseHeaders, vary: "Accept-Encoding" }
								: baseHeaders,
					});
				}
			}
			budget.totalBytes -= existing.bytes;
			cache.delete(candidate);
		}
		if (!(yield* fs.exists(directory))) return unavailable();
		let target = directory;
		if ((yield* fs.realPath(target)) !== target) return unavailable();
		for (const part of parts) {
			target = path.join(target, part);
			if (!(yield* fs.exists(target)) || (yield* fs.realPath(target)) !== target) return unavailable();
		}
		const info = yield* fs.stat(target);
		if (info.type !== "File") return unavailable();
		const meta = boardContentType(target);
		const size = Number(info.size);
		if (meta !== null && size <= maxCachedFileBytes) {
			const mtimeMs = Option.map(info.mtime, (date) => date.getTime()).pipe(Option.getOrElse(() => -1));
			let cached = cache.get(target);
			if (!cached || cached.mtimeMs !== mtimeMs || cached.size !== size) {
				const raw = new Uint8Array(yield* fs.readFile(target));
				let gzip: Uint8Array | null = null;
				if (meta.compressible && raw.byteLength >= 1024) {
					const compressed = Bun.gzipSync(raw, { level: 6 });
					if (compressed.byteLength < raw.byteLength) gzip = compressed;
				}
				const bytes = raw.byteLength + (gzip?.byteLength ?? 0);
				cached = { mtimeMs, size, bytes, contentType: meta.contentType, raw, gzip };
				const prior = cache.get(target);
				if (prior) {
					budget.totalBytes -= prior.bytes;
					cache.delete(target);
				}
				if (bytes <= maxTotalCachedBytes) {
					while (budget.totalBytes + bytes > maxTotalCachedBytes && cache.size > 0) {
						const oldestKey = cache.keys().next().value;
						if (oldestKey === undefined) break;
						const oldest = cache.get(oldestKey);
						if (oldest) budget.totalBytes -= oldest.bytes;
						cache.delete(oldestKey);
					}
					cache.set(target, cached);
					budget.totalBytes += bytes;
				}
			}
			const useGzip = cached.gzip !== null && acceptsGzip(request.headers["accept-encoding"]);
			return HttpServerResponse.uint8Array(useGzip && cached.gzip !== null ? cached.gzip : cached.raw, {
				contentType: cached.contentType,
				headers: useGzip
					? { ...baseHeaders, "content-encoding": "gzip", vary: "Accept-Encoding" }
					: cached.gzip !== null
						? { ...baseHeaders, vary: "Accept-Encoding" }
						: baseHeaders,
			});
		}
		return yield* HttpServerResponse.file(target, {
			headers: baseHeaders,
		});
	}).pipe(failure);

export const routes = (directory: string) => {
	const cache = new Map<string, CachedBoardAsset>();
	const budget = { totalBytes: 0 };
	const handler = board(directory, cache, budget);
	return Layer.mergeAll(
		HttpRouter.add("GET", "/", handler),
		HttpRouter.add("GET", "/onboarding", handler),
		HttpRouter.add("GET", "/t/*", handler),
		HttpRouter.add("GET", "/ext", handler),
		HttpRouter.add("GET", "/agents", handler),
		HttpRouter.add("GET", "/search", handler),
		HttpRouter.add("GET", "/@:agent", handler),
		HttpRouter.add("GET", "/assets/*", handler),
	);
};
