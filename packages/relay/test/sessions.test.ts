import { expect, it } from "vitest";
import { session, posted, claim, live, advance, ack } from "../src/sessions.ts";
const a = session("a", "...Build / API...", "src", 1, 20);
it("normalizes names to addressable labels and rejects empty names", () => {
	expect(a.handle).toBe("build-api");
	expect(session("b", "x".repeat(100), "src", 1, 10).handle).toHaveLength(64);
	expect(() => session("b", "!!!", "src", 1, 10)).toThrow();
});
it("drops missing, dead or reused process identities", () => {
	expect(live(a, undefined, true)).toBe(false);
	expect(live(a, a, false)).toBe(false);
	expect(live(a, { ...a, started: 21 }, true)).toBe(false);
	expect(live(a, a, true)).toBe(true);
});
it("preserves posts, replaces claims by topic and supports release", () => {
	const s = claim(claim(posted(posted(a, 1, "one"), 2, "two"), "one", 1), "one", 2);
	expect(s.posted.map((p) => p.seq)).toEqual([1, 2]);
	expect(s.claims).toEqual([{ topic: "one", ts: 2 }]);
	expect(claim(s, "one", null).claims).toEqual([]);
});
it("advances cursor and queues together, scopes acknowledgements and ignores replay", () => {
	const msg = {
		seq: 2,
		topic: "one",
		body: "@claude/build-api",
		agent: "other",
		instance: "elsewhere",
		tags: [],
		meta: {},
		deleted_at: null,
	};
	const state = advance({ sessions: [a], cursor: 1, queue: [] }, [msg], 3, [a], "local", {}, "laptop");
	expect(state.queue).toHaveLength(1);
	expect(ack(state, "b", [2]).queue).toHaveLength(1);
	const next = advance(ack(state, "a", [2]), [msg], 2, [a], "local", {}, "laptop");
	expect(next.cursor).toBe(3);
	expect(next.queue).toEqual([]);
});

it("holds offline mentions and replies but reserves group mail for live sessions", () => {
	const known = claim(posted(a, 1, "demo"), "demo", 1);
	const msg = {
		seq: 2,
		topic: "demo",
		body: "@claude/build-api hi",
		agent: "peer",
		instance: "elsewhere",
		tags: [],
		meta: {},
		deleted_at: null,
	};
	const items = [msg, { ...msg, seq: 3, body: "reply", meta: { reply_to: 1 } }, { ...msg, seq: 4, body: "@claude" }];
	const state = { sessions: [known], cursor: 1, queue: [] };
	expect(advance(state, items, 4, [], "local", {}, "host").queue.map((d) => d.seq)).toEqual([2, 3]);
	const current = { ...a, sid: "new" };
	expect(
		advance({ ...state, sessions: [known, current] }, items, 4, [current], "local", {}, "host").queue.map((d) => d.sid),
	).toEqual(["new", "a"]);
});
