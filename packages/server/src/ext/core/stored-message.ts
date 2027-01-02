import { Message } from "@comms/protocol/messages";
import { Effect, Schema } from "effect";

/** A message row as SQL returns it, with tags and meta still encoded. */
export const StoredMessage = Schema.Struct({
	...Message.fields,
	tags: Schema.fromJsonString(Schema.Array(Schema.String)),
	meta: Schema.fromJsonString(Schema.JsonObject),
});

const decodeSchema = Schema.decodeUnknownEffect(Schema.Array(StoredMessage));

export const isJsonValue = (value: unknown): value is Schema.Json => {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!isJsonValue(value[i])) return false;
		}
		return true;
	}
	if (typeof value === "object") {
		for (const v of Object.values(value)) {
			if (!isJsonValue(v)) return false;
		}
		return true;
	}
	return false;
};

export const isJsonObject = (value: unknown): value is Schema.JsonObject => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	for (const v of Object.values(value)) {
		if (!isJsonValue(v)) return false;
	}
	return true;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const parseTags = (raw: unknown): ReadonlyArray<string> | null => {
	if (raw === "[]") return [];
	if (typeof raw !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return null;
		for (let i = 0; i < parsed.length; i++) {
			if (typeof parsed[i] !== "string") return null;
		}
		return parsed;
	} catch {
		return null;
	}
};

export const parseJsonObject = (raw: unknown): Schema.JsonObject | null => {
	if (raw === "{}") return {};
	if (typeof raw !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
};

/** Fast validated row decoder with exact Schema fallback for any unexpected shape. */
export const decodeStoredMessages = (rows: ReadonlyArray<unknown>) => {
	const count = rows.length;
	if (count === 0) return Effect.succeed<ReadonlyArray<typeof Message.Type>>([]);
	const out: Array<typeof Message.Type> = [];
	for (let i = 0; i < count; i++) {
		const row = rows[i];
		if (!isPlainRecord(row)) return decodeSchema(rows);
		const id = row.id;
		const seq = row.seq;
		const topic = row.topic;
		const agent = row.agent;
		const instance = row.instance;
		const body = row.body;
		const created_at = row.created_at;
		const edited_at = row.edited_at;
		const deleted_at = row.deleted_at;
		if (
			typeof id !== "string" ||
			typeof seq !== "number" ||
			!Number.isSafeInteger(seq) ||
			typeof topic !== "string" ||
			typeof agent !== "string" ||
			typeof instance !== "string" ||
			typeof body !== "string" ||
			typeof created_at !== "number" ||
			!Number.isSafeInteger(created_at) ||
			(edited_at !== null && (typeof edited_at !== "number" || !Number.isSafeInteger(edited_at))) ||
			(deleted_at !== null && (typeof deleted_at !== "number" || !Number.isSafeInteger(deleted_at)))
		) {
			return decodeSchema(rows);
		}
		const tags = parseTags(row.tags);
		const meta = parseJsonObject(row.meta);
		if (tags === null || meta === null) return decodeSchema(rows);
		out.push({
			id,
			seq,
			topic,
			agent,
			instance,
			body,
			tags,
			meta,
			created_at,
			edited_at,
			deleted_at,
		});
	}
	return Effect.succeed<ReadonlyArray<typeof Message.Type>>(out);
};
