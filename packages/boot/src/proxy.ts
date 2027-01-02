import { applicationBearerPattern, baseVersionHeader, headerLabel, tokenExpiresHeader } from "@comms/protocol/headers";
import { isReservedIngressPath } from "./application-ingress.ts";
import { ingressEnabled } from "./ingress-configuration.ts";
import { recoveryRoute } from "./recovery-http.ts";
import { settingsRoute } from "./settings-http.ts";
import { recoveryManifest } from "./route-discovery.ts";
import { buildRevision } from "./build-revision.ts";
import { childErrorPolicy } from "./child-error-policy.ts";
import { downloadFailure } from "./preparation-process.ts";
import { restartRoute } from "./restart-http.ts";
import { databaseRestoreRoute } from "./database-restore-http.ts";
import { backupRoute } from "./backup-http.ts";
import { Clock, Crypto, Effect, Ref } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { Auth } from "./auth.ts";
import { AuthError } from "./auth-error.ts";
import { authenticate, authErrorResponse, authFailure, authRoute, namesGrant, sessionCookie } from "./auth-http.ts";
import { grantChannel, grantPathAllowed, grantRoute } from "./grant-http.ts";
import { reachesAttempt } from "./internal-channel.ts";
import { editRoute } from "./edit-http.ts";
import { admitAnonymous, admitGrant, admitQueued } from "./proxy-admission.ts";
import { exchange } from "./proxy-exchange.ts";
import { passkeyManagementRoute } from "./passkey-management-http.ts";
import { passkeyCodeRoute } from "./passkey-code-http.ts";
import { oidcRoute } from "./oidc-http.ts";
import { oidcCallbackPath } from "./identity-links.ts";
import { accountRoute } from "./account-http.ts";
import { tokenMintRoute } from "./token-mint-http.ts";
import { tokenRoute } from "./token-http.ts";
import { enrollmentRoute } from "./enrollment-http.ts";
import { eventRoute } from "./event-http.ts";
import { BootHttp } from "./boot-http.ts";
import { Events } from "./events.ts";

const help = `chirp local development bootloader

GET /_boot/settings  Human-only revisioned storage percentages.
POST /_boot/settings  Change {revision,patch} with a fresh settings.change assertion; retain proof for exact retries.
GET /health        Bootloader liveness (independent of the child).
GET /_boot/recovery  Human source-recovery page, independent of the child.
GET /_boot/status  Child state, bounded stderr tail and passkey/origin diagnostics.
GET /_boot/generations  Persistent generation history (also /api/generations).
GET /_boot/db/backups  Human-only backup catalog.
POST /_boot/db/backup  Capture a consistent app backup (human or fs scope).
POST /_boot/db/restore  Human-only database restore with a fresh db.restore assertion.
POST /_boot/restart {}  Human session and fresh boot.restart assertion; exits for the external supervisor to restart.
POST /_boot/reset {}  Human-only source reset to image seed with a fresh app.reset assertion; data and pages stay current.
GET /_boot/events?limit=100  Read boot recovery events with read scope; optional since and wait=0..60.

Source snapshots and restart recovery are active. Child crashes retry their snapshot three times,
then try older known-good snapshots. Human passkey setup and login are available at /setup and /auth/login.
Private routes require a session or agent access token. POST /auth/enroll starts enrollment; approval uses a fresh passkey.
POST /auth/refresh rotates a refresh credential; retry with the same Idempotency-Key after a lost response.
GET /_boot/enrollments and /_boot/tokens list account metadata for the human session.
POST /_boot/tokens mints a pair with a human session and fresh token.mint assertion; keep the exact proof for retries.
GET /_boot/auth/passkeys lists keys; passkey.add and passkey.delete assertions authorize key changes.
POST /_boot/auth/passkey-code {origin?} with a passkey.code assertion issues a 10-minute one-time code; redeem it at /auth/passkey-code.
A code bound to a new origin activates that origin when redeemed there. GET/DELETE /_boot/auth/origins lists or removes runtime origins.
GitHub and Google sign-in goes through OIDC_ISSUER (auth.chirp.wiki by default): POST /_boot/auth/oidc/start, then /auth/oidc/callback.
GET /_boot/auth/identities lists linked accounts and this session's pending links; linking and unlinking need identity.link and identity.unlink assertions.
A linked account only opens a session. It is not a recovery path: passkeys and REOPEN_SETUP are the way back in.
POST /_boot/tokens/:family/revoke requires a human session and fresh token.revoke passkey assertion.
Extension grants: the live app asks boot to hold access for an agent; the human approves at /approve/<id>, and boot
answers the app's calls naming that grant. Boot keeps the credential; revoke a grant like any token family.
POST /api/lock acquires the editor; GET/PUT/DELETE /api/fs/app/<path> reads or stages source.
Save ${headerLabel(baseVersionHeader)} from GET; PUT ?reload=0&baseVersion=<token> stages raw bytes.
Use baseVersion=null only for an absent file. POST /api/reload rehearses and cuts over. Failed edits retain the repair lock.
POST /api/reload?release=1 releases the lock after a successful edit.
POST /api/revert {} undoes the latest app batch; {path}, {batch}, or {version} selects retained source history.
POST /api/revert {generation:n} restores a retained whole source tree and rebuilds its locked dependencies.
Source-only revert needs your edit lock and empty staging; source must have complete retained provenance.
POST /api/revert {generation:n,withDb:true} restores source and its exact pre-flip backup with a fresh generation.restore assertion.
Local commands bind to 127.0.0.1 by default. The development image publishes only to host loopback.
If first startup fails, repair source through /api/fs/app/<path> and POST /api/reload, or fix DATA_DIR/app and restart the launcher.
After a healthy startup, restarts use the newest known-good snapshot even if the editable source is broken.
`;

const reserved: readonly string[] = Object.freeze([
	"/api/fs",
	"/api/lock",
	"/api/reload",
	"/api/revert",
	"/api/generations",
	"/api/tokens",
	"/auth",
	"/approve",
	"/setup",
]);
/** Board pages and assets anyone may read; the app serves them. */
const publicPaths: readonly string[] = Object.freeze([
	"/onboarding",
	"/favicon.svg",
	"/assets/board.js",
	"/assets/style.css",
	"/assets/schibsted-grotesk-latin.woff2",
	"/assets/schibsted-grotesk-latin-ext.woff2",
	"/assets/schibsted-grotesk-italic-latin.woff2",
	"/assets/pixelify-sans-latin.woff2",
	"/assets/jetbrains-mono-latin.woff2",
	"/init",
	"/init.md",
	"/page-assets/markdown.css",
	"/page-assets/highlight.css",
	"/page-assets/mermaid.js",
	"/page-assets/mermaid-init.js",
	"/page-assets/tailwind.js",
]);
// Browsers fetch a worker's script with `Service-Worker: script`, to register it and at the update check after each
// navigation in its scope. Clearing storage there unregisters a worker installed before this refusal; cookies stay.
const serviceWorkerHeader = "service-worker";
const serviceWorkerRefused = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: {
				code: "service_worker_refused",
				message: "Boot refuses service workers on the board origin.",
				hint: "A worker here could answer boot's own sign-in, setup and approval pages. Serve app content without one.",
				retriable: false,
			},
		},
		{ status: 403, headers: { "cache-control": "no-store", "clear-site-data": '"storage"' } },
	);

export const proxy = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest;
	const rawUrl = request.url;
	if (
		rawUrl === "/health" &&
		request.headers[serviceWorkerHeader] === undefined &&
		(request.method === "GET" || request.method === "HEAD")
	) {
		return HttpServerResponse.jsonUnsafe({ status: "ok", revision: yield* buildRevision });
	}
	const { child, authConfig, editing, requests, backups, restores, captures, phase, restart, storeIdentity } =
		yield* BootHttp;
	const ingress = yield* Ref.get((yield* BootHttp).ingress);
	const auth = yield* Auth;
	const events = yield* Events;
	const started = yield* Clock.monotonicTimeNanos;
	const qIndex = rawUrl.indexOf("?");
	const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
	const needsUrlParse =
		!rawPath.startsWith("/") ||
		rawPath.startsWith("//") ||
		rawPath.includes("%") ||
		rawPath.includes("\\") ||
		rawPath.includes("..");
	const parsedUrl = needsUrlParse ? new URL(rawUrl, "http://localhost") : null;
	const path = parsedUrl ? parsedUrl.pathname : rawPath;
	const search = parsedUrl ? parsedUrl.search : qIndex === -1 ? "" : rawUrl.slice(qIndex);
	const url = { pathname: path, search };
	const crypto = yield* Crypto.Crypto;
	const requestId = Buffer.from(yield* crypto.randomBytes(16)).toString("hex");
	// Polls and the child protocol must not manufacture events that wake themselves.
	const excluded =
		["/health", "/_boot/status", "/api/events", "/_boot/events", "/api/stream"].includes(path) ||
		path === "/_kernel" ||
		path.startsWith("/_kernel/") ||
		path.startsWith("/_boot/seq") ||
		path.startsWith("/_boot/events/") ||
		(path === "/_boot/db/backup" && request.headers["x-boot-secret"] !== undefined);
	const observed = excluded
		? null
		: yield* requests({
				started,
				method: request.method,
				path,
				// The sign-in callback's code, state and issuer are never recorded, not even redacted.
				search: path === oidcCallbackPath ? "" : url.search,
				userAgent: request.headers["user-agent"],
				identity: null,
				generation: 0,
				requestId,
			});
	const applicationBearer = applicationBearerPattern.test(request.headers.authorization ?? "");
	const boardSession = (request.headers.cookie ?? "")
		.split(";")
		.some((part) => part.trim().startsWith(`${sessionCookie}=`));
	const grant = namesGrant(request);
	/** Authenticates when required, then serves boot's edit and diagnostic routes or forwards to the live child. */
	/** grantEpoch is the live attempt a grant request was validated against; admission must still reach it. */
	const forward = (authenticated: boolean, managedIngress: boolean, grantEpoch?: string) =>
		authFailure(
			Effect.gen(function* () {
				let identity = authenticated || grant ? yield* authenticate(auth, request) : null;
				if (observed) yield* observed.attribute(identity, 0);
				// Boot's own edit, event and diagnostic routes run before admission, so a grant must still come from the
				// routed live attempt here too; a cutover since validation refuses instead of letting a retiring child act.
				if (grantEpoch !== undefined && !reachesAttempt(yield* Ref.get(child.traffic.route), grantEpoch))
					return authErrorResponse("board_busy");
				if (identity?.kind === "human" && !["GET", "HEAD", "OPTIONS"].includes(request.method))
					yield* auth.relyingParty(request.headers.origin);
				const expires = (response: HttpServerResponse.HttpServerResponse) =>
					identity ? HttpServerResponse.setHeader(response, tokenExpiresHeader, String(identity.expiresAt)) : response;
				if (identity && (path === "/_boot/updates/claim" || path === "/_boot/updates/policy")) {
					const method = path === "/_boot/updates/policy" ? "GET" : "POST";
					if (request.method !== method) return HttpServerResponse.empty({ status: 405, headers: { allow: method } });
					if (identity.kind !== "agent" || !identity.scopes.includes("read") || !identity.scopes.includes("write"))
						return yield* new AuthError({ code: "scope_required" });
					if (url.search) return yield* new AuthError({ code: "invalid_request" });
					if (method === "GET")
						return expires(
							HttpServerResponse.jsonUnsafe(
								{ policy: (yield* auth.settings).update_policy },
								{ headers: { "cache-control": "no-store" } },
							),
						);
					const policy = yield* auth.claimUpdate;
					const response =
						policy === null
							? HttpServerResponse.empty({ status: 204 })
							: HttpServerResponse.jsonUnsafe({
									policy,
									revision: yield* buildRevision,
								});
					return expires(HttpServerResponse.setHeader(response, "cache-control", "no-store"));
				}
				if (identity) {
					if (
						path.startsWith("/_boot/") ||
						path === "/api/lock" ||
						path.startsWith("/api/lock/") ||
						path === "/api/fs" ||
						path.startsWith("/api/fs/") ||
						path === "/api/reload" ||
						path === "/api/revert"
					) {
						const edited = yield* editRoute(
							{ ...editing, writable: (yield* Ref.get(phase))._tag === "Ready" },
							auth,
							identity,
							restores,
						);
						if (edited) return expires(edited);
					}
				}
				if (path.startsWith("/_boot/")) {
					const eventResponse = yield* eventRoute(
						events,
						child.attempts,
						identity,
						child.channelGate,
						child.traffic.route,
						authenticate(auth, request).pipe(
							Effect.map((current) => current.scopes.includes("read")),
							Effect.orElseSucceed(() => false),
						),
					);
					if (eventResponse) return expires(eventResponse);
				}
				if (
					(path === "/_boot/status" || path === "/_boot/generations" || path === "/api/generations") &&
					identity?.kind !== "human" &&
					!identity?.scopes.includes("fs")
				)
					return yield* new AuthError({ code: "scope_required" });

				const readDiagnostics = Effect.gen(function* () {
					const state = yield* Ref.get(child.status);
					const safeState = {
						...state,
						error: state.error === null ? null : child.redact(state.error),
						stderr: child.redact(state.stderr),
					};
					const generations = yield* Ref.get(child.generations);
					const lastGood = generations.find((generation) => generation.good === 1)?.n ?? null;
					return { safeState, generations, lastGood };
				});
				if (path === "/_boot/status" && request.method === "GET") {
					const { safeState, lastGood } = yield* readDiagnostics;
					return expires(
						HttpServerResponse.jsonUnsafe({
							revision: yield* buildRevision,
							ingress,
							authenticated: true,
							child: safeState,
							source_recovery_error: yield* Ref.get(child.sourceError).pipe(
								Effect.map((error) => (error === null ? null : child.redact(error))),
							),
							store_identity: storeIdentity
								? yield* Effect.gen(function* () {
										return yield* storeIdentity;
									}).pipe(Effect.orElseSucceed(() => null))
								: null,
							traffic: yield* child.traffic.state,
							// Null means no write is pending, so a failed read must not look like it.
							pending_write_since: yield* events.pendingSince.pipe(Effect.orElseSucceed(() => "unavailable")),
							passkey_origins: yield* auth.passkeyOriginState.pipe(Effect.orElseSucceed(() => null)),
							last_good: lastGood,
						}),
					);
				}
				if ((path === "/_boot/generations" || path === "/api/generations") && request.method === "GET") {
					const { generations, lastGood } = yield* readDiagnostics;
					return expires(
						HttpServerResponse.jsonUnsafe({
							items: generations.map((generation) => ({
								...generation,
								error: generation.error === null ? null : child.redact(generation.error),
								stderr: generation.stderr === null ? null : child.redact(generation.stderr),
							})),
							last_good: lastGood,
						}),
					);
				}
				if (
					path === "/_boot" ||
					path.startsWith("/_boot/") ||
					reserved.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
				) {
					return expires(
						HttpServerResponse.jsonUnsafe(
							{
								error: {
									code: "not_implemented",
									message: "This boot route is not implemented.",
									hint: "GET /_boot lists available routes.",
									retriable: false,
								},
							},
							{ status: 501 },
						),
					);
				}
				const unavailable = () =>
					Effect.gen(function* () {
						const diagnostic = identity?.kind === "human" || identity?.scopes.includes("fs");
						if (!diagnostic) {
							return HttpServerResponse.jsonUnsafe(
								{
									error: {
										code: "app_unavailable",
										message: "The server child is unavailable.",
										hint: "GET /_boot/status and /_boot/generations for diagnostics. Open /_boot/recovery for human source undo. GET /_boot explains local recovery.",
										retriable: true,
									},
								},
								{ status: 503 },
							);
						}
						const { safeState, lastGood } = yield* readDiagnostics;
						const undownloaded = safeState.error_code === "preparation_download_failed";
						// Redaction can hide the details; the recorded code still decides the answer.
						const download = undownloaded ? downloadFailure(safeState.stderr) : null;
						return HttpServerResponse.jsonUnsafe(
							{
								error: undownloaded
									? {
											code: "preparation_download_failed",
											message: `Chirp could not download its packages from ${download?.host ?? "its package registry"}${download ? ` (${download.reason})` : ""}.`,
											hint: childErrorPolicy.preparation_download_failed.hint,
											retriable: true,
										}
									: {
											code: "app_unavailable",
											message: "The server child is unavailable.",
											hint: "GET /_boot/status and /_boot/generations for diagnostics. Open /_boot/recovery for human source undo. GET /_boot explains local recovery.",
											retriable: true,
										},
								child: safeState,
								last_good: lastGood,
							},
							{ status: 503 },
						);
					});
				const admission = yield* grant
					? admitGrant(child.traffic, request, identity, grantEpoch)
					: managedIngress
						? admitAnonymous(child.traffic, request, applicationBearer)
						: admitQueued(child.traffic, request, identity, authenticate(auth, request));
				if (admission._tag === "Refused") return admission.response;
				identity = admission.identity;
				if (admission._tag === "Unavailable") return expires(yield* unavailable());
				const { destination } = admission;
				if (observed) yield* observed.attribute(identity, destination.generation);
				return yield* exchange({
					auth,
					request,
					url,
					destination,
					identity,
					managedIngress,
					applicationBearer,
					requestId,
					trace: observed?.trace,
				}).pipe(
					Effect.catch(() => unavailable()),
					Effect.map(expires),
				);
			}),
		);
	const routed = Effect.gen(function* () {
		if (grant) {
			// A grant never falls through to another credential path, the secret branch or managed ingress.
			const publicResponse = yield* publicRoute;
			if (publicResponse) return publicResponse;
			const channel = yield* grantChannel(request, child);
			if (channel === null || !grantPathAllowed(request.method, parsedUrl ?? new URL(rawUrl, "http://localhost")))
				return authErrorResponse("grant_forbidden");
			if ((yield* Ref.get(phase))._tag === "Stopping") return authErrorResponse("boot_unavailable", 503);
			// The enclosing app request is itself admitted, so nothing past here may wait on a freeze or the operation
			// gate: admission, page publication and reload each refuse with board_busy instead of queuing.
			return yield* forward(false, false, channel.epoch);
		}
		// App bearer credentials cannot invoke boot surfaces or silently replace a supplied board session.
		if (applicationBearer && (!ingressEnabled(ingress) || boardSession || isReservedIngressPath(path)))
			return authErrorResponse("token_invalid");
		// Recovery help carries a public yes/no on whether stored passkeys match an allowed origin; detail needs auth.
		if (path === "/_boot" && request.method === "GET") {
			const ok = yield* auth.passkeyOriginState.pipe(
				Effect.map((state): boolean | null => state.ok),
				Effect.orElseSucceed(() => null),
			);
			return HttpServerResponse.text(
				`${help}${
					ok === null
						? ""
						: ok
							? "\npasskey_origins_ok: true\n"
							: "\npasskey_origins_ok: false\nSome stored passkeys belong to no address this board serves. The operator can restore the previous origin variables or recover with REOPEN_SETUP=1; details are in the boot log and /_boot/status.\n"
				}`,
			);
		}
		const publicResponse = yield* publicRoute;
		if (publicResponse) return publicResponse;
		const grantResponse = yield* grantRoute(auth, authConfig, child);
		if (grantResponse) return grantResponse;
		if (
			request.headers["x-boot-secret"] !== undefined ||
			path.startsWith("/_boot/seq") ||
			path === "/_boot/events/append"
		) {
			const internal = yield* eventRoute(
				events,
				child.attempts,
				null,
				child.channelGate,
				child.traffic.route,
				Effect.succeed(true),
				captures,
			);
			if (internal) return internal;
		}
		if ((yield* Ref.get(phase))._tag === "Stopping") return authErrorResponse("boot_unavailable", 503);
		// Fast-path skip boot-only admin/auth routes on ordinary app traffic (/api/*, /p/*, /assets/*, /t/*, /mcp).
		if (
			path.startsWith("/_boot/") ||
			path === "/auth" ||
			path.startsWith("/auth/") ||
			path === "/setup" ||
			path.startsWith("/setup/") ||
			path === "/approve" ||
			path.startsWith("/approve/") ||
			path === "/favicon.svg" ||
			path === "/api/tokens" ||
			path.startsWith("/api/tokens/")
		) {
			const recoveryResponse = yield* recoveryRoute(auth);
			if (recoveryResponse) return recoveryResponse;
			const settingsResponse = yield* settingsRoute(auth);
			if (settingsResponse) return settingsResponse;
			const restarted = yield* restartRoute(auth, restart);
			if (restarted) return restarted;
			const authResponse = yield* authRoute(auth, requestId);
			if (authResponse) return authResponse;
			const oidcResponse = yield* oidcRoute(auth, requestId);
			if (oidcResponse) return oidcResponse;
			const passkeyResponse = yield* passkeyManagementRoute(auth);
			if (passkeyResponse) return passkeyResponse;
			const passkeyCodeResponse = yield* passkeyCodeRoute(auth);
			if (passkeyCodeResponse) return passkeyCodeResponse;
			const enrollmentResponse = yield* enrollmentRoute(auth, authConfig, editing);
			if (enrollmentResponse) return enrollmentResponse;
			if ((yield* Ref.get(phase))._tag !== "Ready" && request.method === "POST" && path === "/_boot/db/backup")
				return authErrorResponse("boot_unavailable", 503);
			const backupResponse = yield* backupRoute(auth, backups, captures);
			if (backupResponse) return backupResponse;
			const restored = yield* databaseRestoreRoute(restores, auth);
			if (restored) return restored;
			const accountResponse = yield* accountRoute(auth);
			if (accountResponse) return accountResponse;
			const mintResponse = yield* tokenMintRoute(auth);
			if (mintResponse) return mintResponse;
			const tokenResponse = yield* tokenRoute(auth);
			if (tokenResponse) return tokenResponse;
		}
		const explicitCredential = (request.headers.authorization !== undefined && !applicationBearer) || boardSession;
		const isPublic = (request.method === "GET" || request.method === "HEAD") && publicPaths.includes(path);
		const managedIngress =
			!explicitCredential &&
			(!isPublic || applicationBearer) &&
			ingressEnabled(ingress) &&
			!isReservedIngressPath(path);
		return yield* forward((!isPublic && !managedIngress) || explicitCredential, managedIngress);
	}).pipe(Effect.tap((response) => (observed ? observed.respond(response) : Effect.void)));
	return yield* observed ? routed.pipe(Effect.withParentSpan(observed.span)) : routed;
});

/** Immutable liveness/help and control-path exclusion work before the store can open. */
export const publicRoute = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest;
	// Shared with the init and identity-upgrade-pending handlers, so a previously installed worker is refused
	// (and unregistered) even before the full proxy is installed.
	if (request.headers[serviceWorkerHeader] !== undefined) return serviceWorkerRefused();
	const raw = request.url;
	const qIndex = raw.indexOf("?");
	const rawPath = qIndex === -1 ? raw : raw.slice(0, qIndex);
	// Fast path for normal ASCII paths without escapes, backslashes, double slashes, or _kernel segments.
	const needsFullControlCheck =
		!rawPath.startsWith("/") ||
		rawPath.startsWith("//") ||
		rawPath.includes("%") ||
		rawPath.includes("\\") ||
		rawPath.includes("/_kernel") ||
		rawPath.includes("..");
	const path = needsFullControlCheck ? new URL(raw, "http://localhost").pathname : rawPath;
	if (needsFullControlCheck) {
		// Reserve the child control namespace before any public or authenticated admission.
		// A target such as //h/_kernel reads differently as sent and as routed, where h is a host; neither may name it.
		const controlPaths = yield* Effect.try(() =>
			[raw.startsWith("/") ? new URL(`http://localhost${raw}`).pathname : path, path].map(
				(candidate) =>
					new URL(`http://localhost${decodeURIComponent(candidate).replaceAll("\\", "/").replace(/\/+/g, "/")}`)
						.pathname,
			),
		).pipe(Effect.orElseSucceed(() => null));
		if (controlPaths === null) return HttpServerResponse.empty({ status: 400 });
		if (controlPaths.some((candidate) => candidate === "/_kernel" || candidate.startsWith("/_kernel/")))
			return HttpServerResponse.empty({ status: 403 });
	}
	if (path === "/health" && (request.method === "GET" || request.method === "HEAD")) {
		return HttpServerResponse.jsonUnsafe({ status: "ok", revision: yield* buildRevision });
	}
	if (path === "/.well-known/agent.json") {
		if (request.method !== "GET" && request.method !== "HEAD")
			return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
		return HttpServerResponse.jsonUnsafe(recoveryManifest(yield* buildRevision), {
			headers: { "cache-control": "no-store" },
		});
	}
	if (path === "/_boot" && request.method === "GET") return HttpServerResponse.text(help);
	return null;
});
