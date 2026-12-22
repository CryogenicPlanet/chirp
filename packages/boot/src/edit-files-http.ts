import { baseVersionHeader } from "@comms/protocol/headers";
import { Effect } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { authoritative, type EditContext, ownership, requireLock } from "./edit-context.ts";
import { type EditSubject, errorResponse } from "./edit-failure.ts";
import { requestBytes } from "./request-bytes.ts";
import { SourceRejected } from "./source-schema.ts";

/** Reads, stages or publishes one path. Source stages under the lock; pages publish at once without it. */
export const filesRoute = (context: EditContext, route: string) =>
	Effect.gen(function* () {
		const { request } = context;
		const name = yield* Effect.try({
			try: () => decodeURIComponent(route.slice("/_boot/fs/".length)),
			catch: () => new SourceRejected({ code: "invalid_path", path: route }),
		});
		// A page refusal names pages; the docs work to keep the two apart and the text must not undo it.
		const subject = name.startsWith("pages/") ? "page" : "source";
		if (request.method === "GET") return yield* readFile(context, name, subject);
		if (request.method !== "PUT" && request.method !== "DELETE")
			return errorResponse("method_invalid", 405, undefined, undefined, subject);
		return yield* writeFile(context, name, subject);
	});

const readFile = ({ editing, identity, url, known }: EditContext, name: string, subject: EditSubject) =>
	Effect.gen(function* () {
		if (url.searchParams.has("baseVersion"))
			return errorResponse("unsupported_query", 400, undefined, undefined, subject);
		if (url.searchParams.has("history"))
			return HttpServerResponse.jsonUnsafe({ items: yield* editing.source.history(name) });
		const directory = name.endsWith("/") ? name.slice(0, -1) : name;
		const reader = known?.holder_family === identity.id ? ownership(identity, known) : undefined;
		const items = yield* editing.source.browse(directory, reader);
		if (items !== null) return HttpServerResponse.jsonUnsafe({ items }, { headers: { "cache-control": "no-store" } });
		if (name.endsWith("/") || name === "app" || name === "pages")
			return errorResponse("file_not_found", 404, undefined, undefined, subject);
		const image = yield* editing.source.read(name, reader);
		if (image.content === null) return errorResponse("file_not_found", 404, undefined, undefined, subject);
		return HttpServerResponse.uint8Array(image.content, {
			headers: {
				"content-type":
					subject === "page" && name.toLowerCase().endsWith(".md")
						? "text/markdown; charset=utf-8"
						: "application/octet-stream",
				[baseVersionHeader]: image.sha ?? "",
				etag: `"${image.sha}"`,
				"cache-control": "no-store",
			},
		});
	});

const writeFile = (context: EditContext, name: string, subject: EditSubject) =>
	Effect.gen(function* () {
		const { editing, identity, request, url, known } = context;
		const match = request.headers["if-match"];
		const absent = request.headers["if-none-match"];
		const tokens = url.searchParams.getAll("baseVersion");
		const token = tokens[0];
		if (
			(match !== undefined && (absent !== undefined || !/^"[a-f0-9]{64}"$/.test(match))) ||
			(absent !== undefined && absent !== "*") ||
			tokens.length > 1 ||
			(token !== undefined && (match !== undefined || absent !== undefined || !/^(?:[a-f0-9]{64}|null)$/.test(token)))
		)
			return errorResponse("precondition_invalid", 400, undefined, undefined, subject);
		const baseVersion =
			token === "null"
				? null
				: (token ?? (match !== undefined ? match.slice(1, -1) : absent === "*" ? null : undefined));
		if (request.method === "PUT" && baseVersion === undefined)
			return errorResponse("precondition_required", 400, undefined, undefined, subject);
		if (subject === "page") {
			if ([...url.searchParams.keys()].some((key) => key !== "baseVersion"))
				return errorResponse("unsupported_query", 400, undefined, undefined, subject);
			const content = request.method === "PUT" ? yield* readBytes(request, name) : null;
			return yield* authoritative(
				context,
				editing.withPagePublication(
					Effect.acquireUseRelease(
						editing.source.preparePages(identity.agent, [
							{ path: name, content, ...(baseVersion === undefined ? {} : { baseVersion }) },
						]),
						(id) =>
							editing.source.publish(id).pipe(Effect.as(HttpServerResponse.jsonUnsafe({ published: true, batch: id }))),
						(id) => editing.source.discard(id).pipe(Effect.ignore),
					),
					identity.held !== undefined,
				),
			);
		}
		yield* requireLock(identity, known);
		const content = request.method === "PUT" ? yield* readBytes(request, name) : null;
		yield* authoritative(context, editing.source.stage(ownership(identity, known), name, content, baseVersion));
		if (url.searchParams.get("reload") === "0")
			return HttpServerResponse.jsonUnsafe({ staged: true, lock: (yield* editing.lock.inspect).value });
		return HttpServerResponse.jsonUnsafe(
			yield* authoritative(
				context,
				editing.cutover.reload(ownership(identity, known), {
					check: url.searchParams.get("check") === "1",
					release: url.searchParams.get("release") === "1",
				}),
			),
		);
	});

const readBytes = (request: HttpServerRequest.HttpServerRequest, name: string) =>
	requestBytes(request, 8_388_608, new SourceRejected({ code: "invalid_text", path: name })).pipe(
		Effect.timeout("5 seconds"),
	);
