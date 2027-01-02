import { Effect, Layer, Path } from "effect";
import { failure, identity } from "./conversation-request.ts";
import { HttpRouter, HttpServerResponse } from "effect/unstable/http";

// Only these package-owned files are public; never serve a node_modules directory.
const assets = Object.freeze([
	["markdown.css", "github-markdown-css/github-markdown-light.css"],
	["highlight.css", "highlight.js/styles/github.min.css"],
	["mermaid.js", "mermaid/dist/mermaid.min.js"],
	["tailwind.js", "@tailwindcss/browser"],
] as const);
const headers = Object.freeze({
	"cache-control": "no-cache",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
});
export const routes = Layer.mergeAll(
	// Unlike the assets above, which boot serves before sign-in, the comment client is only for signed-in readers.
	HttpRouter.add(
		"GET",
		"/page-assets/comments.js",
		Effect.gen(function* () {
			yield* identity("read");
			const path = yield* Path.Path;
			return yield* HttpServerResponse.file(path.join(import.meta.dirname, "page-comments.js"), {
				contentType: "text/javascript; charset=utf-8",
				headers,
			});
		}).pipe(failure),
	),
	HttpRouter.add(
		"GET",
		"/page-assets/mermaid-init.js",
		Effect.succeed(
			HttpServerResponse.text("mermaid.initialize({startOnLoad:true,theme:'default',securityLevel:'strict'});", {
				contentType: "text/javascript; charset=utf-8",
				headers,
			}),
		),
	),
	...assets.map(([name, dependency]) =>
		HttpRouter.add(
			"GET",
			`/page-assets/${name}`,
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const resolved = yield* Effect.try(() => {
					try {
						return Bun.resolveSync(dependency, process.cwd());
					} catch {
						return import.meta.resolve(dependency);
					}
				});
				const file = resolved.startsWith("file://") ? yield* path.fromFileUrl(new URL(resolved)) : resolved;
				return yield* HttpServerResponse.file(file, {
					contentType: name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
					headers,
				});
			}).pipe(failure),
		),
	),
);
