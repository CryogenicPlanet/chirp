import type { ErrorDetail } from "@comms/protocol/errors";

export const validTopic = (topic: string) =>
	topic.length <= 200 && /^@?[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(topic);
/** One sentence about the grammar, named beside it, so every path refusal says the same thing. */
export const topicPathDetail = (field: string): ErrorDetail => ({
	field,
	hint: "Topic paths are lowercase: letters, digits, dot, underscore and hyphen, joined by /, optionally starting with @, at most 200 characters.",
});
