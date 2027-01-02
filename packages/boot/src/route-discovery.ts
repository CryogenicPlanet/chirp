import { assertionHeader, authExtension, headerLabel, scopesHeader } from "@comms/protocol/headers";
import type { Schema } from "effect";

type Access =
	| "agent-write"
	| "public"
	| "read"
	| "fs"
	| "human"
	| "proof"
	| "device-secret"
	| "refresh-token"
	| "action-dependent";
// Immutable descriptors live beside the handlers that own these routes. Private child IPC is intentionally excluded.
const routes = [
	[
		"get",
		["/_boot/updates/policy"],
		"agent-write",
		"Recheck the current agent update policy before installation. Requires an enrolled read/write agent. Does not claim a check.",
	],
	[
		"post",
		["/_boot/updates/claim"],
		"agent-write",
		"At session start an enrolled read/write agent can claim the board's daily stable release check. No body. Returns 204 when disabled or already claimed, otherwise {policy,revision,feed,topic,instructions}. No deployment authority.",
	],
	[
		"get",
		["/_boot/settings"],
		"human",
		"Read revisioned storage percentages and agent update policy. Internal settings and recovery receipts are never exposed.",
	],
	[
		"post",
		["/_boot/settings"],
		"human",
		`Change {revision,patch} with exact Origin and a fresh settings.change ${headerLabel(assertionHeader)} bound to that body and session. patch may contain storage and update_policy (off, notify, ask or automatic). public_paths is retired; configure operator application-managed ingress and explicit live routes instead. Calendar retention is retired: new event_retention changes are refused with invalid_request; only previously accepted exact signed retries remain readable. Repeat the exact proof and body after a lost response to read the first accepted result; it never reapplies over a later change.`,
	],
	[
		"get",
		["/health"],
		"public",
		"Bootloader liveness, independent of the app, and revision: the commit this image was built from (null when unstamped).",
	],
	["head", ["/health"], "public", "Bootloader liveness without a response body."],
	[
		"get",
		["/_boot"],
		"public",
		"Plain-text boot recovery help, ending with passkey_origins_ok: true or false. False means some stored passkeys belong to no address this board serves; detail is on /_boot/status.",
	],
	[
		"get",
		["/.well-known/agent.json"],
		"public",
		"Immutable boot recovery manifest. Follow api_url for the full live application route table.",
	],
	[
		"get",
		["/_boot/recovery"],
		"human",
		"Immutable source-undo confirmation page; remains available when the app and its board cannot run.",
	],
	[
		"get",
		["/_boot/status"],
		"fs",
		'Child state, recovery diagnostics, traffic state, revision (the commit this image was built from, or null), pending_write_since: when the write now holding the board\'s only sequence reservation began (epoch milliseconds, null when none, "unavailable" when unreadable), and passkey_origins: whether stored passkeys belong to allowed origins, with the mismatch and recovery steps. Human session or fs-scoped bearer.',
	],
	[
		"get",
		["/_boot/generations", "/api/generations"],
		"fs",
		"Retained generation history and last good generation. Human session or fs-scoped bearer.",
	],
	[
		"post",
		["/_boot/restart"],
		"human",
		`Restart boot with strict {}, exact Origin and a fresh boot.restart ${headerLabel(assertionHeader)} bound to params {}. Returns 202 {status:restarting}, then exits gracefully for the external supervisor to relaunch. A lost response is uncertain; no idempotency replay.`,
	],
	[
		"post",
		["/_boot/reset"],
		"human",
		`Reset source to the captured image seed with strict {}, no query parameters, exact Origin and a fresh app.reset ${headerLabel(assertionHeader)} from params {} bound to that seed and session. Rehearses and cuts over; preserves messages, pages and identities. Returns {generation,status,lock,error?,stderr?}; a lost response is uncertain and the proof is single-use.`,
	],
	["get", ["/_boot/db/backups"], "human", "List retained app database backups; optional limit and before cursor."],
	[
		"post",
		["/_boot/db/backup"],
		"fs",
		"Capture a consistent app database backup. Send {}. Human session with Origin or fs-scoped bearer. An uncertain failure requires inspecting the backup catalog before retrying.",
	],
	[
		"post",
		["/_boot/db/restore"],
		"human",
		`Restore {backup} (or {id}) with exact Origin and a fresh db.restore ${headerLabel(assertionHeader)}. Optional Idempotency-Key binds retries.`,
	],
	[
		"get",
		["/_boot/fs/{path}", "/api/fs/{path}"],
		"fs",
		"Read app/ or pages/ source, browse a directory, or list file versions with ?history. path may contain slashes. Raw files return ETag for conditional writes.",
	],
	[
		"put",
		["/_boot/fs/{path}", "/api/fs/{path}"],
		"fs",
		"Write raw source bytes with required ?baseVersion=<SHA-256 from GET>, or baseVersion=null for a new file. Single If-Match: quoted ETag or If-None-Match: * aliases are accepted instead. Missing/combined/invalid conditions return 400; stale bytes return 409 stale_base. app/ requires your edit lock; ?reload=0 stages, ?check=1 rehearses, ?release=1 releases after success. pages/ publishes without the app lock.",
	],
	[
		"delete",
		["/_boot/fs/{path}", "/api/fs/{path}"],
		"fs",
		"Delete source. Optional If-Match: quoted SHA-256 ETag or If-None-Match: *; mismatch returns 409 stale_base. app/ requires your edit lock and follows reload semantics; pages/ publishes directly.",
	],
	["get", ["/_boot/lock", "/api/lock"], "fs", "Inspect the current source edit lock."],
	[
		"post",
		["/_boot/lock", "/api/lock"],
		"fs",
		"Acquire the source edit lock with JSON {ttl?,note?}, or {}. A competing holder returns 423.",
	],
	[
		"delete",
		["/_boot/lock", "/api/lock"],
		"fs",
		`Release your edit lock. ?break=1 instead requires a human session and fresh lock.break ${headerLabel(assertionHeader)} bound to the observed lock.`,
	],
	[
		"post",
		["/_boot/reload", "/api/reload"],
		"fs",
		"Rehearse and publish your locked source overlay. Send {}. ?check=1 checks only; ?release=1 releases after successful cutover.",
	],
	[
		"post",
		["/_boot/revert", "/api/revert"],
		"fs",
		`Restore source with {} or one selector {path}, {batch}, {version}, {generation}. App undo requires your lock and empty staging. Optional Idempotency-Key. For {generation,withDb:true}, a human session, exact Origin and fresh generation.restore ${headerLabel(assertionHeader)} bound to the exact generation, backup and optional Idempotency-Key are required; restores both source and that backup.`,
	],
	[
		"get",
		["/_boot/events"],
		"read",
		"Read bounded boot recovery diagnostics, enrollment records and boot-written request records while the app is unavailable. Enrollment records are enrollment.approved, enrollment.denied and enrollment.collected; creating an enrollment is anonymous and records nothing. Humans and fs agents see every request record; other agents see only their own. Request records carry method, path, query parameters with credential values redacted, user agent, status, boot's error_code when boot refused the request, and lost when earlier records of the same actor could not be stored; a record with outcome lost carries only that count. Read scope; private current failure detail additionally requires human or fs authority. Optional since (exclusive), limit (1–200) and wait (0–60 seconds); defaults to the latest 100 events. Diagnostic cursors are not application event cursors; pending app publication cannot hide boot failures. Application event browsing belongs to /api/events.",
	],
	[
		"post",
		["/_boot/enroll", "/auth/enroll"],
		"public",
		"Start enrollment with {name,kind,host}; host must be lowercase. Returns id, device_secret, user_code, approve_url and expires_at. Collection is one-time.",
	],
	[
		"post",
		["/_boot/enroll/{id}", "/auth/enroll/{id}"],
		"device-secret",
		"Poll with {device_secret} and optional ?wait=0..60. Returns 202 {status:pending,expires_at} or 200 with a one-time credential pair; 410 requires re-enrollment. An empty or malformed id, or any method but POST, returns 404 enrollment_invalid.",
	],
	[
		"get",
		["/_boot/approve/{id}", "/approve/{id}"],
		"public",
		"Immutable enrollment approval page displaying the user code, when a pending request expires, and passkey controls. An extension grant's page instead names the extension, agent and label from boot's record, starts with fs unticked and grants 90 days; its optional ?return= same-origin path is where the page goes after the decision. A malformed or unknown link, including one copied with a trailing character, returns 404 approval_link_invalid.",
	],
	[
		"post",
		["/_boot/enroll/{id}/approve"],
		"proof",
		`Approve or deny with {decision,scopes,long_lived}, exact Origin and a fresh enrollment.decide ${headerLabel(assertionHeader)}. No prior session required. An extension grant accepts only scopes its extension asked for, with long_lived false.`,
	],
	[
		"post",
		["/_boot/refresh", "/auth/refresh"],
		"refresh-token",
		"Rotate {refresh}. Optional Idempotency-Key. Retry the same predecessor during the fixed 60-second replay window after a lost response.",
	],
	[
		"get",
		["/setup"],
		"public",
		"First-passkey setup page; available only before setup completes, or for one recovery passkey on the primary origin per boot process while the operator sets REOPEN_SETUP=1. A #code= fragment fills in the setup code and is removed from the address.",
	],
	[
		"get",
		["/_boot/auth/state"],
		"public",
		"Whether first-passkey setup is required, whether that setup must also name the board's human (owner_required), and whether the caller has a verified human session. Explicit credentials are authenticated; no credential or passkey details are returned.",
	],
	[
		"get",
		["/auth/login"],
		"public",
		"Human passkey sign-in page. Requested without the session cookie, as a link from another site is, it asks /_boot/auth/state and goes straight to ?next= when the browser already holds a session and ?next= is a board page, not an API, boot, sign-in, approval or setup route. ?provider=github or google acts only when the page offers that provider, because an identity from it is linked: it starts that provider's sign-in, or, under the same board-page rule, goes straight to ?next= when the browser is already signed in.",
	],
	[
		"post",
		["/_boot/auth/setup/options"],
		"public",
		"Start first-passkey registration with {code,name} from boot stdout or the operator command, and exact Origin. name is what agents call the human, required while no owner is recorded (see owner_required) and ignored afterwards, so a reopened setup never renames: an agent name other than boot, system, mcp, here or one an agent holds or has requested, else owner_name_invalid before any passkey is created. Returns {id,options,identities}: identities lists {provider,label} for each GitHub or Google identity the operator offered with that code, which finishing links; it is empty without an offer and for a reopened setup.",
	],
	[
		"post",
		["/_boot/auth/setup/verify"],
		"public",
		"Complete setup with {id,response} registration proof and exact Origin. Stores the passkey, records the owner name the challenge started with, links any identities offered with the code in the same commit, and issues a secure human session cookie, as passkey sign-in does.",
	],
	[
		"post",
		["/_boot/auth/login/options"],
		"public",
		"Start passkey login with {} and exact Origin. Refused with passkey_origin_mismatch while no stored passkey belongs to an allowed origin.",
	],
	[
		"post",
		["/_boot/auth/login/verify"],
		"public",
		"Verify {id,response} passkey assertion with exact Origin; issues a secure human session cookie.",
	],
	["post", ["/_boot/auth/logout"], "human", "Revoke and clear the human session; exact Origin required."],
	[
		"post",
		["/_boot/auth/challenge"],
		"action-dependent",
		`Create {action,params} challenge for enrollment.decide, token.mint, token.revoke, lock.break, db.restore, generation.restore, boot.restart, app.reset, settings.change, passkey.add, passkey.delete, passkey.code, origin.remove, identity.link {id} or identity.unlink {id}. Exact Origin required; all except enrollment.decide require a human session. Browser options use the RP ID of the request's origin. Complete using ${headerLabel(assertionHeader)}: base64url JSON {id,response}.`,
	],
	[
		"get",
		["/auth/passkey-code"],
		"public",
		"Page for redeeming a one-time add-passkey code on this origin; registers a passkey bound to its RP ID and signs the human in.",
	],
	[
		"post",
		["/_boot/auth/passkey-code/options"],
		"public",
		"Start code redemption with {code}, formatted SELECTOR-SECRET (12 and 16 hex characters, case-insensitive), and exact Origin: an allowed origin, or the origin the code is bound to. Refuses bearer credentials and boards with no passkey. A malformed code, an unknown selector, or an origin that is neither allowed nor bound gets one identical passkey_code_invalid refusal and spends nothing; from the third wrong secret for the live selector, redemption locks for 60 seconds, doubling per further wrong secret, and the code survives until it expires. A code bound to a domain not yet allowed first has the board GET a one-time proof from that domain (https, no redirects, 5 seconds); if the domain does not serve it, redemption is refused with origin_unproven and spends no attempt. One proof fetch runs per code at a time; a concurrent redemption gets origin_unproven.",
	],
	[
		"post",
		["/_boot/auth/passkey-code/verify"],
		"public",
		"Finish redemption with {id,response} registration proof and the same exact Origin. Adds the passkey, activates a bound origin whose proof succeeded, consumes the code and issues a secure human session cookie.",
	],
	[
		"get",
		["/_boot/auth/origin-proof/{id}"],
		"public",
		"Returns the one-time proof value the board is fetching through a newly named domain while that proof is live, and 404 otherwise. It confirms the domain routes to this board before redemption activates it.",
	],
	[
		"get",
		["/_boot/enrollments"],
		"human",
		"List complete persisted enrollment metadata as {items}; all query parameters are refused.",
	],
	[
		"get",
		["/_boot/tokens"],
		"human",
		"List complete token-family metadata as {items}; all query parameters are refused. Never returns token secrets. held_by names the extension a grant acts through; boot holds that family's credential and revocation ends the grant.",
	],
	[
		"post",
		["/_boot/tokens", "/api/tokens"],
		"human",
		`Mint a token pair with exact Origin and a fresh token.mint ${headerLabel(assertionHeader)}. Optional Idempotency-Key must be bound in the challenge.`,
	],
	[
		"post",
		["/_boot/tokens/{family}/revoke", "/api/tokens/{family}/revoke"],
		"human",
		`Revoke a family with {}, exact Origin and a fresh token.revoke ${headerLabel(assertionHeader)}.`,
	],
	["get", ["/_boot/auth/passkeys"], "human", "List registered passkey metadata."],
	[
		"post",
		["/_boot/auth/passkeys/options"],
		"human",
		"Start additional-passkey registration with {label} and exact Origin.",
	],
	[
		"post",
		["/_boot/auth/passkeys/verify"],
		"human",
		`Finish registration with {id,label,response}, exact Origin and a fresh passkey.add ${headerLabel(assertionHeader)}.`,
	],
	[
		"delete",
		["/_boot/auth/passkeys/{id}"],
		"human",
		`Delete a passkey with {}, exact Origin and a fresh passkey.delete ${headerLabel(assertionHeader)}. The last key, and the last key for a configured origin's RP ID, cannot be deleted.`,
	],
	[
		"post",
		["/_boot/auth/passkey-code"],
		"human",
		`Create a one-time add-passkey code with {origin?}, exact Origin and a fresh passkey.code ${headerLabel(assertionHeader)} bound to that body. Returns {code,origin,expires_at} once; the code lasts 10 minutes and replaces any earlier code. An origin (https; RP ID is its hostname; loopback names and IP addresses only when the board itself runs on localhost) stays pending and grants nothing until the code is redeemed from it. The host must already route that domain to this board.`,
	],
	["delete", ["/_boot/auth/passkey-code"], "human", "Revoke the live add-passkey code with {} and exact Origin."],
	[
		"get",
		["/_boot/auth/origins"],
		"human",
		"List allowed browser origins: configured (not removable), runtime origins activated by a redeemed code, and a pending code origin, each with its RP ID and passkey count.",
	],
	[
		"delete",
		["/_boot/auth/origins"],
		"human",
		`Remove a runtime origin with {origin}, exact Origin and a fresh origin.remove ${headerLabel(assertionHeader)}. Refuses configured origins, the request's own origin, and origins whose RP ID still has passkeys unless another allowed origin serves that RP ID. Ends sessions issued on the removed origin.`,
	],
	[
		"get",
		["/auth/oidc/client.json"],
		"public",
		"This board's OAuth client metadata document for its sign-in issuer (OIDC_ISSUER, auth.chirp.wiki by default): client_id, client_name and a redirect_uri for every allowed origin. 404 while OIDC_ISSUER=none.",
	],
	[
		"post",
		["/_boot/auth/oidc/start"],
		"action-dependent",
		"Start GitHub or Google sign-in with {intent:login|link, provider:github|google, next?} and exact Origin; login requires an identity already linked for that provider (identity_not_linked otherwise), link requires a human session, and bearer or grant credentials are refused. Returns {authorization_url} and sets a 10-minute __Host-chirp_oidc cookie binding the round trip to this browser; the page then navigates to the issuer itself.",
	],
	[
		"get",
		["/auth/oidc/callback"],
		"public",
		"The issuer's return with code, state and iss, from the browser that started. Claims the state before redeeming so a concurrent callback cannot spend it; any refusal has already spent that state. Login opens an ordinary human session only for an identity already linked, matched by issuer and subject; link holds the verified identity for /@<owner>?link=<id> to confirm. Answers an HTML page that continues by a same-site navigation. A linked identity is not a recovery path; passkeys and REOPEN_SETUP are.",
	],
	[
		"get",
		["/_boot/auth/identities"],
		"human",
		"List linked GitHub and Google identities {id,issuer,provider,label,created_at,last_used_at,active}, this session's pending links newest first, and the providers this board can link. An identity from an issuer the board no longer uses is inactive and can only be removed.",
	],
	[
		"post",
		["/_boot/auth/identities"],
		"human",
		`Link this session's pending identity with {pending}, exact Origin and a fresh identity.link ${headerLabel(assertionHeader)} bound to {id: pending}.`,
	],
	[
		"delete",
		["/_boot/auth/identities/{id}"],
		"human",
		`Unlink an identity with {}, exact Origin and a fresh identity.unlink ${headerLabel(assertionHeader)} bound to {id}. Ends every other session, because sessions do not record how they were opened.`,
	],
] as const satisfies ReadonlyArray<readonly [string, readonly string[], Access, string]>;

export const recoveryManifest = (revision: string | null) => {
	const boot: Record<string, Schema.JsonObject> = {};
	for (const [method, aliases, access, description] of routes) {
		for (const path of aliases) {
			boot[path] = {
				...boot[path],
				[method]: {
					description,
					[authExtension]: access,
					security:
						access === "agent-write"
							? [{ commsBootAccess: [] }]
							: access === "human"
								? [{ commsBootSession: [] }]
								: access === "fs" || access === "read"
									? [{ commsBootSession: [] }, { commsBootAccess: [] }]
									: [],
					[scopesHeader]:
						access === "agent-write" ? ["read", "write"] : access === "fs" || access === "read" ? [access] : [],
					parameters: [...path.matchAll(/\{([^}]+)\}/g)].map((match) => ({
						name: match[0].slice(1, -1),
						in: "path",
						required: true,
						schema: { type: "string" },
					})),
					responses: {
						default: { description: "See operation description; failures use {error:{code,message,hint,retriable}}." },
					},
				},
			};
		}
	}
	return {
		name: "chirp",
		revision,
		endpoints: boot,
		components: {
			securitySchemes: {
				commsBootSession: { type: "apiKey", in: "cookie", name: "__Host-comms_session" },
				commsBootAccess: {
					type: "http",
					scheme: "bearer",
					description: `Enrolled access token; required scopes are given by ${scopesHeader}.`,
				},
			},
		},
		init_url: "/init",
		api_url: "/api",
		recovery_url: "/_boot",
		auth: "passkey session or enrolled bearer access token",
		enrollment_url: "/auth/enroll",
		refresh_url: "/auth/refresh",
		capabilities: ["events", "source-edits", "reload", "enrollment", "refresh"],
	};
};
