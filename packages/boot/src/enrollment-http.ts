import { bootRoute, checkBootOrigin } from "./boot-route.ts";
import { SettingsChange } from "./settings-schema.ts";
import { SourceResetParams } from "./source-reset-schema.ts";
import type { Editing } from "./edit-context.ts";
import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/unstable/http";
import type { Auth } from "./auth.ts";
import { AuthError } from "./auth-error.ts";
import type { AuthConfig } from "./auth-origins.ts";
import { assertionProof, humanSession, authFailure, authErrorResponse, body } from "./auth-http.ts";
import { AddPasskey, DeletePasskey } from "./passkey-management-schema.ts";
import { PasskeyCodeParams, RemoveOrigin } from "./passkey-code-schema.ts";
import { MintBinding } from "./token-mint-schema.ts";
import { DatabaseRestoreInput, databaseRestoreParams, GenerationRestoreParams } from "./database-restore-schema.ts";
import { BreakLock } from "./lock-break.ts";
import { RevokeFamily } from "./refresh-schema.ts";
import { EnrollmentDecision } from "./enrollment-schema.ts";
import { IdentityAction } from "./oidc-schema.ts";
import { approvalClient, approvalPage, approvalReturn } from "./enrollment-page.ts";

const challengeInput = Schema.Union([
	Schema.Struct({ action: Schema.Literal("settings.change"), params: SettingsChange }),
	Schema.Struct({ action: Schema.Literal("app.reset"), params: SourceResetParams }),
	Schema.Struct({ action: Schema.Literal("generation.restore"), params: GenerationRestoreParams }),
	Schema.Struct({ action: Schema.Literal("boot.restart"), params: Schema.Record(Schema.String, Schema.Never) }),
	Schema.Struct({ action: Schema.Literal("db.restore"), params: DatabaseRestoreInput }),
	Schema.Struct({ action: Schema.Literal("passkey.add"), params: AddPasskey }),
	Schema.Struct({ action: Schema.Literal("passkey.delete"), params: DeletePasskey }),
	Schema.Struct({ action: Schema.Literal("passkey.code"), params: PasskeyCodeParams }),
	Schema.Struct({ action: Schema.Literal("origin.remove"), params: RemoveOrigin }),
	Schema.Struct({ action: Schema.Literal("token.mint"), params: MintBinding }),
	Schema.Struct({ action: Schema.Literal("enrollment.decide"), params: EnrollmentDecision }),
	Schema.Struct({ action: Schema.Literal("token.revoke"), params: RevokeFamily }),
	Schema.Struct({ action: Schema.Literal("lock.break"), params: BreakLock }),
	Schema.Struct({ action: Schema.Literal("identity.link"), params: IdentityAction }),
	Schema.Struct({ action: Schema.Literal("identity.unlink"), params: IdentityAction }),
]);
const decisionInput = Schema.Struct({
	decision: Schema.Literals(["approve", "deny"]),
	scopes: EnrollmentDecision.fields.scopes,
	long_lived: Schema.Boolean,
});
// A link copied with a trailing backtick, quote or period, or one whose enrollment is gone, must not
// fall through to boot's generic not_implemented refusal.
const approvalLinkInvalid = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: {
				code: "approval_link_invalid",
				message: "No enrollment matches this approval link.",
				hint: "Open the approval link exactly as your agent printed it, without trailing characters such as a backtick, quote or period. If the link is exact, the enrollment no longer exists: ask the agent to enroll again.",
				retriable: false,
			},
		},
		{ status: 404, headers: { "cache-control": "no-store" } },
	);
// A poll with an empty or malformed id, or with the wrong method, must not fall through to boot's session refusal:
// its /setup hint sends an agent that lost the id between commands to diagnose sign-in instead.
const enrollmentPathInvalid = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: {
				code: "enrollment_invalid",
				message: "This enrollment path names no enrollment: its id is empty or malformed, or the method is not POST.",
				hint: "Use the exact id that POST /auth/enroll returned: poll with POST /auth/enroll/<id>, and approve through its approve_url. If that id was lost, enroll again.",
				retriable: false,
			},
		},
		{ status: 404, headers: { "cache-control": "no-store" } },
	);
const pageHeaders = Object.freeze({
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
});
export const enrollmentRoute = (auth: Auth["Service"], config: AuthConfig, editing?: Pick<Editing, "cutover">) =>
	Effect.gen(function* () {
		const { request, url } = yield* bootRoute;
		const path = url.pathname;
		const create = request.method === "POST" && ["/auth/enroll", "/_boot/enroll"].includes(path);
		const poll =
			request.method === "POST" ? /^\/(?:auth|_boot)\/enroll\/(e_[A-Za-z0-9_-]{43})$/.exec(path)?.[1] : undefined;
		const decide =
			request.method === "POST" ? /^\/_boot\/enroll\/(e_[A-Za-z0-9_-]{43})\/approve$/.exec(path)?.[1] : undefined;
		if (!poll && !decide && /^\/(?:auth|_boot)\/enroll\//.test(path)) return enrollmentPathInvalid();
		const page = request.method === "GET" ? /^\/(?:_boot\/)?approve\/(e_[A-Za-z0-9_-]{43})$/.exec(path) : null;
		if (!page && request.method === "GET" && /^\/(?:_boot\/)?approve(?:\/|$)/.test(path)) return approvalLinkInvalid();
		const challenge = request.method === "POST" && path === "/_boot/auth/challenge";
		if (request.method === "GET" && path === "/_boot/auth/approval.js")
			return HttpServerResponse.text(approvalClient, { contentType: "text/javascript", headers: pageHeaders });
		if (!create && !poll && !decide && !page && !challenge) return null;
		return yield* authFailure(
			Effect.gen(function* () {
				const approveUrl = (id: string) => `${config.expectedOrigin}/approve/${id}`;
				if (page?.[1]) {
					const info = yield* auth
						.enrollmentInfo(page[1])
						.pipe(
							Effect.catchTag("AuthError", (error) =>
								error.code === "enrollment_invalid" ? Effect.succeed(null) : Effect.fail(error),
							),
						);
					if (info === null) return approvalLinkInvalid();
					// Only a held request's page may send the human back, and only to a same-origin path.
					const returnTo =
						info.held === null ? null : approvalReturn(url.searchParams.get("return"), config.expectedOrigin);
					return HttpServerResponse.text(approvalPage(info, returnTo), {
						contentType: "text/html",
						headers: pageHeaders,
					});
				}
				if (create) {
					if (url.search) return yield* new AuthError({ code: "invalid_request" });
					const input = yield* body(Schema.Struct({ name: Schema.String, kind: Schema.String, host: Schema.String }));
					const result = yield* auth.createEnrollment(input);
					const link = approveUrl(result.id);
					return HttpServerResponse.jsonUnsafe({ ...result, approve_url: link });
				}
				if (poll) {
					if ([...url.searchParams.keys()].some((key) => key !== "wait") || url.searchParams.getAll("wait").length > 1)
						return yield* new AuthError({ code: "invalid_request" });
					const value = url.searchParams.get("wait"),
						wait = value === null ? 0 : Number(value);
					if (value === "" || !Number.isInteger(wait) || wait < 0 || wait > 60)
						return yield* new AuthError({ code: "invalid_request" });
					const input = yield* body(Schema.Struct({ device_secret: Schema.String }));
					const deadline = (yield* Clock.currentTimeMillis) + wait * 1000;
					while (true) {
						const result = yield* auth.collectEnrollment(poll, input.device_secret);
						if (result.status !== "pending" || (yield* Clock.currentTimeMillis) >= deadline)
							return HttpServerResponse.jsonUnsafe(result, { status: result.status === "pending" ? 202 : 200 });
						yield* Effect.sleep("100 millis");
					}
				}
				yield* checkBootOrigin("enrollmentHuman", request, auth);
				if (url.search) return yield* new AuthError({ code: "invalid_request" });
				if (challenge) {
					const input = yield* body(challengeInput);
					// Browser options name the RP ID of the origin the human is using.
					const ceremonies = auth.at(yield* auth.relyingParty(request.headers.origin));
					if (input.action === "passkey.code" || input.action === "origin.remove") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							yield* input.action === "passkey.code"
								? ceremonies.startPasskeyCodeAssertion(input.params, session.id)
								: ceremonies.startOriginRemoveAssertion(input.params, session.id),
						);
					}
					if (input.action === "passkey.add" || input.action === "passkey.delete") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							yield* input.action === "passkey.add"
								? ceremonies.startPasskeyAddAssertion(input.params, session.id)
								: ceremonies.startPasskeyDeleteAssertion(input.params, session.id),
						);
					}
					if (input.action === "identity.link" || input.action === "identity.unlink") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							yield* input.action === "identity.link"
								? ceremonies.startIdentityLinkAssertion(input.params, session.id)
								: ceremonies.startIdentityUnlinkAssertion(input.params, session.id),
						);
					}
					if (input.action === "settings.change") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(yield* ceremonies.startSettingsAssertion(input.params, session.id));
					}
					if (input.action === "app.reset") {
						const session = yield* humanSession(auth, request);
						const editor = editing;
						if (!editor) return authErrorResponse("boot_unavailable", 503);
						return HttpServerResponse.jsonUnsafe(
							yield* ceremonies.startSourceResetAssertion(yield* editor.cutover.seedDigest, session.id),
						);
					}
					if (input.action === "generation.restore") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							yield* ceremonies.startGenerationRestoreAssertion(input.params, session.id),
						);
					}
					if (input.action === "boot.restart") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(yield* ceremonies.startRestartAssertion(session.id));
					}
					if (input.action === "db.restore") {
						const session = yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(
							yield* ceremonies.startDatabaseRestoreAssertion(databaseRestoreParams(input.params), session.id),
						);
					}
					if (input.action === "token.mint") {
						yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(yield* ceremonies.startMintAssertion(input.params));
					}
					if (input.action === "lock.break") {
						yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(yield* ceremonies.startLockBreakAssertion(input.params));
					}
					if (input.action === "token.revoke") {
						yield* humanSession(auth, request);
						return HttpServerResponse.jsonUnsafe(yield* ceremonies.startRevocationAssertion(input.params));
					}
					return HttpServerResponse.jsonUnsafe(yield* ceremonies.startEnrollmentAssertion(input.params));
				}
				if (decide) {
					const input = yield* body(decisionInput);
					const proof = yield* assertionProof(request);
					return HttpServerResponse.jsonUnsafe(yield* auth.decideEnrollment({ id: decide, ...input }, proof));
				}
				return HttpServerResponse.empty({ status: 404 });
			}).pipe(Effect.map(HttpServerResponse.setHeader("cache-control", "no-store"))),
		);
	});
