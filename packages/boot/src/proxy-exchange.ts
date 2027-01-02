import {
	agentHeader,
	applicationCookiePrefix,
	applicationIngressPath,
	authKindHeader,
	headerPrefix,
	ingressChallengeHeader,
	ingressTargetHeader,
	initHeader,
	initStaleHeader,
	initVersionHeader,
	instanceHeader,
	labelHeader,
	requestIdHeader,
	scopesHeader,
	tokenExpiresHeader,
	traceparentHeader,
} from "@comms/protocol/headers";
import { Clock, Effect, Stream } from "effect";
import {
	Cookies,
	HttpBody,
	HttpClient,
	HttpClientRequest,
	type HttpClientResponse,
	type HttpServerRequest,
	HttpServerResponse,
} from "effect/unstable/http";
import { applicationCookies } from "./application-ingress.ts";
import type { Auth } from "./auth.ts";
import { AuthError } from "./auth-error.ts";
import { authenticate, authFailure, sessionCookie } from "./auth-http.ts";
import type { VerifiedIdentity } from "./enrollment.ts";
import { oidcCookie } from "./oidc-http.ts";
import type { Destination } from "./traffic.ts";

/** One admitted request on its way to the app. */
export interface Exchange {
	readonly auth: Auth["Service"];
	readonly request: HttpServerRequest.HttpServerRequest;
	readonly url: URL;
	readonly destination: Destination;
	readonly identity: VerifiedIdentity | null;
	readonly managedIngress: boolean;
	readonly applicationBearer: boolean;
	readonly requestId: string;
	readonly trace: string | undefined;
}

const hopHeaders: readonly string[] = Object.freeze([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);
const emptyTokens: ReadonlySet<string> = new Set();
const connectionTokens = (header: string | undefined): ReadonlySet<string> =>
	header === undefined || header === ""
		? emptyTokens
		: new Set(
				header
					.toLowerCase()
					.split(",")
					.map((name) => name.trim()),
			);
const appendVary = (headers: Record<string, string>, token: string) => {
	const current = headers.vary;
	if (current !== undefined) {
		const parts = current.split(",").map((item) => item.trim().toLowerCase());
		if (parts.includes("*") || parts.includes(token.toLowerCase())) return headers;
	}
	return { ...headers, vary: current === undefined ? token : `${current}, ${token}` };
};
const varyOnServiceWorker = (headers: Record<string, string>) => appendVary(headers, "Service-Worker");
const hasNoTransform = (cacheControl: string | undefined): boolean =>
	cacheControl !== undefined &&
	cacheControl
		.toLowerCase()
		.split(",")
		.some((directive) => directive.trim() === "no-transform");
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
const compressibleContentType = (contentType: string | undefined): boolean => {
	if (contentType === undefined) return false;
	const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	return (
		mime === "application/json" ||
		mime === "application/javascript" ||
		mime === "application/openapi+json" ||
		mime === "image/svg+xml" ||
		mime.startsWith("text/")
	);
};

/** Strips every credential and caller-supplied identity, then adds only what boot verified. */
const outgoingRequest = ({
	request,
	url,
	destination,
	identity,
	managedIngress,
	applicationBearer,
	requestId,
	trace,
}: Exchange) => {
	const connection = connectionTokens(request.headers.connection);
	const headers = Object.fromEntries(
		Object.entries(request.headers).filter(
			([name]) =>
				!hopHeaders.includes(name) &&
				!connection.has(name) &&
				!name.startsWith(headerPrefix) &&
				!name.startsWith("x-forwarded-") &&
				![
					"host",
					"authorization",
					"cookie",
					"x-boot-secret",
					"forwarded",
					"content-length",
					"traceparent",
					"tracestate",
					"baggage",
				].includes(name),
		),
	);
	const outgoing = HttpClientRequest.make(request.method)(
		`http://127.0.0.1:${destination.port}${managedIngress ? applicationIngressPath : url.pathname + url.search}`,
		{
			headers: {
				...headers,
				...(request.headers[initHeader] && /^[a-f0-9]{64}$/.test(request.headers[initHeader])
					? { [initHeader]: request.headers[initHeader] }
					: {}),
				...(managedIngress ? { [ingressTargetHeader]: url.pathname + url.search } : {}),
				...(managedIngress && applicationBearer && !connection.has("authorization")
					? { authorization: request.headers.authorization }
					: {}),
				...(destination.applicationManagedIngress &&
				!connection.has("cookie") &&
				applicationCookies(request.headers.cookie)
					? { cookie: applicationCookies(request.headers.cookie) }
					: {}),
				"x-boot-secret": destination.secret,
				[requestIdHeader]: requestId,
				...(trace ? { [traceparentHeader]: trace } : {}),
				...(identity
					? {
							[agentHeader]: identity.agent,
							[authKindHeader]: identity.kind,
							[instanceHeader]: identity.id,
							[scopesHeader]: identity.scopes.join(","),
							[labelHeader]: identity.label,
							[tokenExpiresHeader]: String(identity.expiresAt),
						}
					: {}),
			},
		},
	);
	if (
		request.method !== "GET" &&
		request.method !== "HEAD" &&
		((request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0") ||
			request.headers["transfer-encoding"] !== undefined)
	)
		return outgoing.pipe(HttpClientRequest.bodyStream(request.stream, { contentType: headers["content-type"] ?? "" }));
	return outgoing;
};

const relayResponse = (
	{ auth, request, url, destination, identity, managedIngress, applicationBearer }: Exchange,
	response: HttpClientResponse.HttpClientResponse,
) =>
	Effect.gen(function* () {
		if (
			managedIngress &&
			!applicationBearer &&
			response.status === 401 &&
			response.headers[ingressChallengeHeader] === "credential_required"
		)
			return yield* authFailure(Effect.fail(new AuthError({ code: "session_invalid" })));
		const connection = connectionTokens(response.headers.connection);
		const responseHeaders = varyOnServiceWorker(
			Object.fromEntries(
				Object.entries(response.headers).filter(
					([name]) =>
						!hopHeaders.includes(name) &&
						!connection.has(name) &&
						name !== "x-boot-secret" &&
						(!name.startsWith(headerPrefix) || [initVersionHeader, initStaleHeader].includes(name)) &&
						name !== "set-cookie" &&
						// One widens a worker's scope over boot's paths; the other could clear boot's session cookie.
						name !== "service-worker-allowed" &&
						name !== "clear-site-data",
				),
			),
		);
		const isEventStream =
			url.pathname === "/api/events" || responseHeaders["content-type"]?.split(";")[0]?.trim() === "text/event-stream";
		const cookies = connection.has("set-cookie")
			? Cookies.empty
			: Cookies.fromIterable(
					Object.values(response.cookies.cookies).filter(
						(cookie) =>
							cookie.name !== sessionCookie &&
							cookie.name !== oidcCookie &&
							// Narrowed only while the live app serves anonymous traffic.
							(!destination.applicationManagedIngress || cookie.name.startsWith(applicationCookiePrefix)),
					),
				);
		const declaredLength = responseHeaders["content-length"];
		const boundedLength =
			declaredLength !== undefined && /^\d+$/.test(declaredLength) ? Number(declaredLength) : Number.NaN;
		// Buffer bounded non-streaming responses directly to avoid ReadableStream + Effect Stream overhead per JSON call.
		if (
			!isEventStream &&
			responseHeaders["content-encoding"] === undefined &&
			responseHeaders["content-range"] === undefined &&
			Number.isFinite(boundedLength) &&
			boundedLength <= 1_048_576
		) {
			let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(yield* response.arrayBuffer);
			let headers = responseHeaders;
			const candidateLength = request.method === "HEAD" ? boundedLength : bytes.byteLength;
			const negotiable =
				candidateLength >= 1024 &&
				compressibleContentType(headers["content-type"]) &&
				!hasNoTransform(headers["cache-control"]) &&
				headers.digest === undefined &&
				headers["content-digest"] === undefined;
			if (negotiable) {
				headers = appendVary(headers, "Accept-Encoding");
				if (request.method !== "HEAD" && acceptsGzip(request.headers["accept-encoding"])) {
					const compressed = Bun.gzipSync(bytes, { level: 4 });
					if (compressed.byteLength < bytes.byteLength) {
						bytes = new Uint8Array(compressed);
						const nextHeaders: Record<string, string> = {
							...headers,
							"content-encoding": "gzip",
							"content-length": String(bytes.byteLength),
						};
						if (nextHeaders.etag !== undefined && !nextHeaders.etag.startsWith("W/")) {
							nextHeaders.etag = `W/${nextHeaders.etag}`;
						}
						headers = nextHeaders;
					}
				}
			}
			const forwarded = HttpServerResponse.empty({ status: response.status, cookies }).pipe(
				HttpServerResponse.setBody(
					bytes.byteLength === 0 ? HttpBody.empty : HttpBody.uint8Array(bytes, headers["content-type"] ?? ""),
				),
				HttpServerResponse.setHeaders(headers),
			);
			return headers["content-type"] === undefined
				? HttpServerResponse.removeHeader(forwarded, "content-type")
				: forwarded;
		}
		const converted = HttpServerResponse.fromClientResponse(response);
		if (converted.body._tag !== "Stream")
			return HttpServerResponse.empty({ status: response.status, cookies, headers: responseHeaders });
		let body = converted.body.stream;
		if (identity && isEventStream) {
			// Authentication remains at the credential boundary even when the app owns the stream.
			body = body.pipe(
				Stream.takeWhileEffect(() =>
					authenticate(auth, request).pipe(
						Effect.map((current) => current.scopes.includes("read")),
						Effect.timeout("2 seconds"),
						Effect.orElseSucceed(() => false),
					),
				),
				Stream.interruptWhen(
					Effect.gen(function* () {
						yield* Effect.sleep(Math.max(0, identity.expiresAt - (yield* Clock.currentTimeMillis)));
					}),
				),
			);
		}
		const forwarded = HttpServerResponse.empty({ status: response.status, cookies }).pipe(
			HttpServerResponse.setBody(HttpBody.stream(body, responseHeaders["content-type"] ?? "")),
			HttpServerResponse.setHeaders(responseHeaders),
		);
		return responseHeaders["content-type"] === undefined
			? HttpServerResponse.removeHeader(forwarded, "content-type")
			: forwarded;
	});

/** Sends the request to the admitted generation and relays its answer without boot's own credentials. */
export const exchange = (admitted: Exchange) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.execute(outgoingRequest(admitted));
		return yield* relayResponse(admitted, response);
	});
