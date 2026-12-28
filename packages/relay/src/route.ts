import { Schema } from "effect";
import type { Session } from "./sessions.ts";

export const Message = Schema.Struct({
	seq: Schema.Int,
	topic: Schema.String,
	body: Schema.String,
	agent: Schema.String,
	instance: Schema.String,
	tags: Schema.Array(Schema.String),
	meta: Schema.JsonObject,
	deleted_at: Schema.NullOr(Schema.Int),
});
export type Message = typeof Message.Type;

const prefix = (topic: string, key: string) => topic === key || topic.startsWith(key + "/");
const oldest = (a: Session, b: Session) => a.started - b.started || a.sid.localeCompare(b.sid);

export function plan(
	m: Message,
	sessions: readonly Session[],
	family: string,
	routes: Readonly<Record<string, string>>,
	label: string,
	known: readonly Session[] = sessions,
) {
	if (m.deleted_at !== null || m.tags.includes("system") || m.meta.mirror === true) return [];
	const own = m.agent === "claude" && m.instance === family;
	const spoke = (s: Session) => s.posted.findLast((p) => p.topic === m.topic)?.seq ?? 0;
	const sorted = [...sessions].sort((a, b) => spoke(b) - spoke(a) || oldest(a, b));
	const byName = (name: string) => sorted.find((s) => s.handle === name) ?? sorted.find((s) => s.folder === name);
	const send = (targets: readonly (Session | undefined)[]) => [
		...new Set(
			targets.flatMap((s) =>
				!s || (own && (s.sid === m.meta.sid || s.posted.some((p) => p.seq === m.seq))) ? [] : [s.sid],
			),
		),
	];
	// Consume the entire path before trimming punctuation, just like the board's mention index.
	const mentions = [
		...m.body.matchAll(/(?<![\p{L}\p{N}\p{M}@/:])@(claude|here)([a-z0-9._/-]*)(?![\p{L}\p{N}\p{M}@/._-])/giu),
	].map((x) => x[0].toLowerCase().replace(/[._-]+$/u, ""));
	// Keep group routing live-only. For a direct address prefer a live name, then the last known owner.
	const addressed = (name: string) =>
		sorted.find((s) => s.handle === name) ??
		known.findLast((s) => s.handle === name) ??
		sorted.find((s) => s.folder === name);
	const group = "@claude/" + label;
	const direct = mentions.filter((x) => x.startsWith("@claude/") && (x !== group || addressed(label)));
	if (direct.length) return send(direct.map((x) => addressed(x.slice(8))));
	const refs = [m.meta.reply_to, m.meta.re, ...Array.from(m.body.matchAll(/#(\d+)\b/g), (x) => x[1])]
		.map((x) => (typeof x === "string" ? Number(x.replace(/^#/, "")) : x))
		.filter((x): x is number => typeof x === "number" && x !== m.seq);
	for (const ref of refs) {
		const author = known.find((s) => s.posted.some((p) => p.seq === ref));
		if (author) return send([author]);
	}
	// Only explicit requests to the group use local topic preferences.
	if (own || !mentions.some((x) => x === "@claude" || x === "@here" || x === group)) return [];
	const winner = sessions
		.flatMap((s) => s.claims.filter((c) => prefix(m.topic, c.topic)).map((c) => ({ s, c })))
		.sort((a, b) => b.c.topic.length - a.c.topic.length || b.c.ts - a.c.ts || oldest(a.s, b.s))[0];
	if (winner) return [winner.s.sid];
	const route = Object.keys(routes)
		.filter((key) => prefix(m.topic, key))
		.sort((a, b) => b.length - a.length)[0];
	if (route !== undefined) return send([byName(routes[route] ?? "")]);
	return send([sorted.find((s) => spoke(s) > 0)]);
}

const SECRET_PATTERNS: readonly RegExp[] = [
	/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/,
	/\bbearer\s+[a-z0-9_.+/-]{12,}/i,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/,
	/\bgithub_pat_[A-Za-z0-9_]{30,}/,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\btskey-[A-Za-z0-9-]{10,}/,
	/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
	/\b(?:password|passwd|secret|token|api[_-]?key|bearer)\b\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{12,}/i,
];
export const looksSecret = (text: string): boolean => SECRET_PATTERNS.some((p) => p.test(text));
