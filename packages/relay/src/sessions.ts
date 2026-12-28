import { Schema } from "effect";
import { type Message, plan } from "./route.ts";

const Session = Schema.Struct({
	sid: Schema.String,
	handle: Schema.String,
	folder: Schema.String,
	pid: Schema.Int,
	started: Schema.Int,
	posted: Schema.Array(Schema.Struct({ seq: Schema.Int, topic: Schema.String })),
	claims: Schema.Array(Schema.Struct({ topic: Schema.String, ts: Schema.Int })),
});
export type Session = typeof Session.Type;
export const State = Schema.Struct({
	cursor: Schema.Int,
	sessions: Schema.Array(Session),
	queue: Schema.Array(
		Schema.Struct({
			sid: Schema.String,
			seq: Schema.Int,
			topic: Schema.String,
			agent: Schema.String,
			replyTo: Schema.optionalKey(Schema.Int),
			body: Schema.String,
		}),
	),
});
export type State = typeof State.Type;
export const handle = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[._-]+/, "")
		.slice(0, 64)
		.replace(/[._-]+$/, "");
export function session(sid: string, name: string, folder: string, pid: number, started: number): Session {
	const label = handle(name);
	if (!label) throw Error("Give the session an alphanumeric name");
	return { sid, handle: label, folder: handle(folder), pid, started, posted: [], claims: [] };
}
export const live = (s: Session, current: Session | undefined, running: boolean) =>
	running && s.sid === current?.sid && s.pid === current.pid && s.started === current.started;
export const posted = (s: Session, seq: number, topic: string): Session => ({
	...s,
	posted: [...s.posted, { seq, topic }].slice(-300),
});
export const claim = (s: Session, topic: string, ts: number | null): Session => ({
	...s,
	claims: [...s.claims.filter((c) => c.topic !== topic), ...(ts === null ? [] : [{ topic, ts }])],
});
export const ack = (state: State, sid: string, seqs: readonly number[]): State => ({
	...state,
	queue: state.queue.filter((d) => d.sid !== sid || !seqs.includes(d.seq)),
});

// Commit the cursor, author history and all destinations of a page in the same snapshot.
export function advance(
	state: State,
	items: readonly Message[],
	cursor: number,
	active: readonly Session[],
	family: string,
	routes: Readonly<Record<string, string>>,
	label: string,
): State {
	let sessions = state.sessions.map((s) => active.find((a) => a.sid === s.sid) ?? s);
	const queue = [...state.queue];
	for (const m of items) {
		if (m.seq <= state.cursor) continue;
		const author =
			m.agent === "claude" && m.instance === family ? sessions.find((s) => s.sid === m.meta.sid) : undefined;
		if (author) {
			sessions = sessions.map((s) => (s === author ? posted(s, m.seq, m.topic) : s));
		}
		const targets = plan(
			m,
			sessions.filter((s) => active.some((a) => a.sid === s.sid)),
			family,
			routes,
			label,
		);
		const parent = m.meta.reply_to;
		for (const sid of targets)
			queue.push({
				sid,
				seq: m.seq,
				topic: m.topic,
				agent: author ? "@claude/" + author.handle : m.agent,
				body: m.body,
				...(typeof parent === "number" && Number.isSafeInteger(parent) && parent > 0 ? { replyTo: parent } : {}),
			});
	}
	return { sessions, queue, cursor: Math.max(cursor, state.cursor) };
}
