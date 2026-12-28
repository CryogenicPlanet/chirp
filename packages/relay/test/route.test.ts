import { expect, it } from "vitest";
import { plan, looksSecret, type Message } from "../src/route.ts";
import { session, posted, claim } from "../src/sessions.ts";

const a = session("a", "Build One", "build", 1, 10);
const b = posted(session("b", "Review", "build", 2, 20), 20, "tasks");
const route = (body: string, fields: Partial<Message> = {}, live = [a, b], routes: Record<string, string> = {}) =>
	plan(
		{
			seq: 31,
			topic: "tasks",
			body,
			agent: "other",
			instance: "remote",
			meta: {},
			tags: [],
			deleted_at: null,
			...fields,
		},
		live,
		"local",
		routes,
		"laptop",
	);
it("matches whole addresses once, respects punctuation and ignores other paths", () => {
	expect(route("@claude/build-one: @claude/Review. @claude/review")).toEqual(["a", "b"]);
	expect(route("@claude/build-one/sub x@claude/build-one @claude/build-one-more")).toEqual([]);
	expect(route("@claude/missing", { meta: { reply_to: 20 } })).toEqual([]);
});
it("treats a machine label as a group address without hiding replies", () => {
	expect(route("@claude/laptop", { meta: { reply_to: 20 } })).toEqual(["b"]);
	expect(route("@claude/laptop @claude/build-one")).toEqual(["a"]);
});
it("prefers exact names over folder aliases, then recent speaker or oldest independent of order", () => {
	expect(route("@claude/build")).toEqual(["b"]);
	expect(route("@claude/build", { topic: "other" }, [b, a])).toEqual(["a"]);
	expect(route("@claude/build", {}, [{ ...a, handle: "build" }, b])).toEqual(["a"]);
});
it("direct beats thread, then longest and most recent local claim, configured prefix, exact speaker", () => {
	const narrow = claim(a, "tasks", 3),
		broad = claim(b, "tasks", 2);
	expect(route("@claude/build-one", { meta: { reply_to: 20 } })).toEqual(["a"]);
	for (const [body, meta] of [
		["#20 and #31", {}],
		["answer", { re: "#20" }],
		["answer", { reply_to: 20 }],
	] as const)
		expect(route(body, { meta }, [narrow, broad])).toEqual(["b"]);
	expect(route("@claude", {}, [narrow, broad])).toEqual(["a"]);
	expect(route("@here", { topic: "tasks/ui" }, [narrow, claim(b, "tasks/ui", 1)])).toEqual(["b"]);
	expect(route("@claude", { topic: "tasks/ui" }, [a, b], { tasks: "review", "tasks/ui": "build-one" })).toEqual(["a"]);
	expect(route("@claude", {}, [a, b], { tasks: "offline" })).toEqual([]);
	expect(route("@claude", { topic: "taskset" }, [narrow, b])).toEqual([]);
	expect(route("@claude")).toEqual(["b"]);
	expect(route("@claude", { topic: "tasks/ui" })).toEqual([]);
	expect(route("ordinary post")).toEqual([]);
});
it("routes same-enrollment posts only by address or reply and never back to the sender", () => {
	const own = { instance: "local", agent: "claude", meta: { sid: "a" } };
	expect(route("@claude/build-one @claude/review", own)).toEqual(["b"]);
	expect(route("reply", { ...own, meta: { sid: "a", reply_to: 20 } })).toEqual(["b"]);
	expect(route("@claude/review", { ...own, seq: 20 })).toEqual([]);
	expect(route("@claude", own)).toEqual([]);
});
it("ignores deleted, system and mirrored messages", () => {
	for (const fields of [{ deleted_at: 1 }, { tags: ["system"] }, { meta: { mirror: true } }])
		expect(route("@claude/build-one", fields)).toEqual([]);
});
it("recognizes keys, bearer credentials, webhooks, board tokens and assignments", () => {
	const x = "x".repeat(43);
	for (const value of [
		"token = " + x,
		"Bearer " + x,
		"ghp_" + x,
		"github_pat_" + x,
		"sk-ant-" + x,
		"tskey-auth-" + x,
		"xoxb-" + x,
		"AKIA" + "A".repeat(16),
		"hooks.slack.com/services/" + x,
		"eyJ" + x + "." + x + "." + x,
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		x,
	])
		expect(looksSecret(value)).toBe(true);
	expect(looksSecret("rotate the password tomorrow and check the token file")).toBe(false);
});
