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
const connectionTokens = (header: string | undefined): ReadonlySet<string> =>
	new Set(
		(header ?? "")
			.toLowerCase()
			.split(",")
			.map((name) => name.trim()),
	);
const varyOnServiceWorker = (headers: Record<string, string>) => {
	const current = headers.vary;
	if (current !== undefined && current.split(",").some((item) => item.trim().toLowerCase() === "service-worker"))
		return headers;
	return { ...headers, vary: current === undefined ? "Service-Worker" : `${current}, Service-Worker` };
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
		const converted = HttpServerResponse.fromClientResponse(response);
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
		if (converted.body._tag !== "Stream")
			return HttpServerResponse.empty({ status: response.status, headers: responseHeaders });
		let body = converted.body.stream;
		if (
			identity &&
			(url.pathname === "/api/events" || responseHeaders["content-type"]?.split(";")[0]?.trim() === "text/event-stream")
		) {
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
		const forwarded = HttpServerResponse.empty({
			status: response.status,
			cookies: connection.has("set-cookie")
				? Cookies.empty
				: Cookies.fromIterable(
						Object.values(response.cookies.cookies).filter(
							(cookie) =>
								cookie.name !== sessionCookie &&
								cookie.name !== oidcCookie &&
								// Narrowed only while the live app serves anonymous traffic.
								(!destination.applicationManagedIngress || cookie.name.startsWith(applicationCookiePrefix)),
						),
					),
		}).pipe(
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
