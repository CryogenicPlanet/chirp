import { mysqlSearchConfig, type MysqlSearchConfig } from "./mysql-search-config.ts";
import { postgresSearchMode } from "./core-search-schema.ts";
import { pgSearchExpression, searchMessages } from "./search.ts";
import { isDescendant, jsonArrayHas, jsonInt, jsonText, on } from "@comms/storage/dialect";
import { Message, MessageInput } from "@comms/protocol/messages";
import type { ErrorDetail } from "@comms/protocol/errors";
import { Publication } from "../../kernel/publication.ts";
import type { Identity } from "../../kernel/identity.ts";
import { decodeStoredMessages } from "./stored-message.ts";
import { topicPathDetail, validTopic } from "./topic-path.ts";
import type { PageMoveIO } from "./topic-page-continuation.ts";
import { Context, Crypto, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, type Statement } from "effect/unstable/sql";
import { type EventRecord } from "@comms/protocol/events";
import { BootChannel, KernelError } from "../../kernel/boot-channel.ts";
import { type TopicMetaInput, type TopicArchiveInput } from "@comms/protocol/topic-operations";
import { mutateTopic } from "./topic-operations.ts";
import { type MessagePatch } from "@comms/protocol/message-patch";
import { mutateMessage } from "./message-operations.ts";
import { publishedMessages } from "./published-messages.ts";
import { publishedTopics } from "./published-topics.ts";
import { markRead } from "./read-marks.ts";
import { moveTopic } from "./topic-move.ts";
import { mentionsIn } from "./message-mentions.ts";
import type { MessageQuery } from "../../kernel/extension-capabilities.ts";

const messageRows = decodeStoredMessages;
const deletedPathRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ path: Schema.String })));
const jsonObject = Schema.encodeSync(Schema.fromJsonString(Schema.JsonObject));
/** Indexed range scan for descendants on SQLite BINARY collation ('/' is 0x2F, '0' is 0x30). */
const topicSubtree = (sql: SqlClient.SqlClient, column: Statement.Fragment, prefix: string) =>
	on(sql, {
		sqlite: () => sql`(${column}=${prefix} OR (${column}>=${`${prefix}/`} AND ${column}<${`${prefix}0`}))`,
		pg: () => sql`(${column}=${prefix} OR ${isDescendant(sql, column, prefix)})`,
		mysql: () => sql`(${column}=${prefix} OR ${isDescendant(sql, column, prefix)})`,
	});
/** Core domain operations consume the same SQL/read/mutation capabilities exposed to extensions. */
export const makeMessages = (
	sql: SqlClient.SqlClient,
	publication: Pick<Publication["Service"], "mutate" | "read">,
	boot: Pick<BootChannel["Service"], "generation">,
	crypto: Crypto.Crypto,
	mysql: MysqlSearchConfig | null = null,
) => {
	const { mutate, read } = publication;
	const create = (identity: Identity, input: typeof MessageInput.Type, key?: string, inputOverride?: string) =>
		Effect.gen(function* () {
			// One code, six unrelated rules: keep them apart so the refusal can name the one that failed.
			const refused = (
				[
					{ invalid: !validTopic(input.topic), ...topicPathDetail("topic") },
					{ invalid: input.body.length === 0, field: "body", hint: "Body cannot be empty." },
					{ invalid: input.body.length > 65536, field: "body", hint: "Body accepts at most 65536 characters." },
					{
						invalid: input.tags?.some((tag) => tag.length > 100) === true,
						field: "tags",
						hint: "Each tag accepts at most 100 characters.",
					},
					{ invalid: (input.tags?.length ?? 0) > 100, field: "tags", hint: "A message accepts at most 100 tags." },
					{
						invalid: key !== undefined && (key.length < 1 || key.length > 200),
						field: "Idempotency-Key",
						hint: "Idempotency-Key accepts 1 through 200 characters.",
					},
				] satisfies ReadonlyArray<ErrorDetail & { readonly invalid: boolean }>
			).find((rule) => rule.invalid);
			if (refused)
				return yield* new KernelError({
					code: "input_invalid",
					detail: { field: refused.field, hint: refused.hint },
				});
			const id = `m_${Buffer.from(yield* crypto.randomBytes(12)).toString("hex")}`;
			const now = (yield* DateTime.nowAsDate).getTime();
			const normalized = { topic: input.topic, body: input.body, tags: input.tags ?? [], meta: input.meta ?? {} };
			const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(MessageInput))(normalized);

			return yield* mutate({
				...(key === undefined
					? {}
					: {
							idempotency: {
								instance: identity.instance,
								key,
								kind: "message.created",
								input: inputOverride ?? encoded,
								outcome: Schema.fromJsonString(Message),
							},
						}),
				body: (reserve) =>
					Effect.gen(function* () {
						if (new TextEncoder().encode(encoded).byteLength > 131072)
							return yield* new KernelError({
								code: "input_invalid",
								detail: { field: "body", hint: "The encoded message must stay under 131072 bytes." },
							});
						const deleted =
							yield* sql`SELECT path FROM topics WHERE deleted_at IS NOT NULL AND (path=${input.topic} OR ${isDescendant(sql, input.topic, sql("path"))}) LIMIT 1`;
						if (deleted.length > 0) return yield* new KernelError({ code: "topic_not_found" });
						const archived =
							yield* sql`SELECT path FROM topics WHERE archived_at IS NOT NULL AND (path=${input.topic} OR ${isDescendant(sql, input.topic, sql("path"))}) LIMIT 1`;
						if (archived.length > 0) return yield* new KernelError({ code: "topic_archived" });
						const parts = input.topic.split("/");
						const missing: Array<{ path: string; parent: string | null; name: string }> = [];
						for (let i = 0; i < parts.length; i++) {
							const path = parts.slice(0, i + 1).join("/");
							if ((yield* sql`SELECT path FROM topics WHERE path=${path}`).length === 0)
								missing.push({ path, parent: i === 0 ? null : parts.slice(0, i).join("/"), name: parts[i] ?? "" });
						}
						const range = yield* reserve(missing.length + 1);
						const records: Array<typeof EventRecord.Type> = [];
						for (const [index, topic] of missing.entries()) {
							const seq = range.from + index;
							yield* sql`INSERT INTO topics(path,parent,name,meta,last_seq,created_at,updated_seq) VALUES(${topic.path},${topic.parent},${topic.name},'{}',${seq},${now},${seq})`;
							records.push({
								seq,
								at: now,
								type: "topic.created",
								level: "info",
								actor: identity.agent,
								instance: identity.instance,
								generation: boot.generation,
								request_id: identity.request,
								topic: topic.path,
								message_id: null,
								payload: topic,
							});
						}
						const message = {
							id,
							seq: range.to,
							...normalized,
							agent: identity.agent,
							instance: identity.instance,
							created_at: now,
							edited_at: null,
							deleted_at: null,
						};
						const tagsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(
							normalized.tags,
						);
						yield* sql`INSERT INTO messages(id,seq,topic,agent,instance,body,tags,meta,created_at,mentions) VALUES(${id},${range.to},${input.topic},${identity.agent},${identity.instance},${input.body},${tagsJson},${jsonObject(normalized.meta)},${now},${JSON.stringify(mentionsIn(input.body))})`;
						for (let i = 0; i < parts.length; i++)
							yield* sql`UPDATE topics SET last_seq=${range.to} WHERE path=${parts.slice(0, i + 1).join("/")}`;
						records.push({
							seq: range.to,
							at: now,
							type: "message.created",
							level: "info",
							actor: identity.agent,
							instance: identity.instance,
							generation: boot.generation,
							request_id: identity.request,
							topic: input.topic,
							message_id: id,
							payload: message,
						});
						return { outcome: message, events: records };
					}),
			});
		});
	const list = (input: MessageQuery) =>
		read((ceiling) =>
			Effect.gen(function* () {
				// A search without a starting point means history: a forward read from now could only come back empty.
				const since = input.since ?? (input.newest || input.q !== undefined ? 0 : ceiling);
				const excluded = typeof input.exclude === "string" ? [input.exclude] : (input.exclude ?? []);
				if (
					!Number.isSafeInteger(since) ||
					since < 0 ||
					excluded.length > 64 ||
					(input.before !== undefined && (!Number.isSafeInteger(input.before) || input.before < 1)) ||
					!Number.isSafeInteger(input.limit) ||
					input.limit < 1 ||
					input.limit > 200 ||
					(input.topic !== undefined && !validTopic(input.topic))
				)
					return yield* new KernelError({ code: "query_invalid" });
				if (since > ceiling) return yield* new KernelError({ code: "cursor_ahead" });
				if (
					(input.tag !== undefined && input.tag.length > 100) ||
					(input.agent !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.agent))
				)
					return yield* new KernelError({ code: "query_invalid" });
				const targets = input.mentions ?? [];
				if (targets.length > 32 || targets.some((target) => !target.startsWith("@") || !validTopic(target)))
					return yield* new KernelError({ code: "query_invalid" });
				const folding =
					input.q === undefined
						? false
						: yield* on(sql, {
								sqlite: () => Effect.succeed(false),
								mysql: () => Effect.succeed(false),
								pg: () => postgresSearchMode(sql).pipe(Effect.map((mode) => mode === "folded")),
							});
				const isPg = on(sql, { sqlite: () => false, pg: () => true, mysql: () => false });
				// Caught-up polls (since === ceiling) or empty sequence windows cannot match any message.
				// Validate search syntax first so invalid queries fail consistently even when caught up.
				const pgQueryExpr = input.q === undefined || !isPg ? null : yield* pgSearchExpression(sql, input.q, folding);
				const bodyMatch =
					input.q === undefined || isPg ? null : yield* searchMessages(sql, input.q, ceiling, folding, mysql);
				if (since === ceiling || (input.before !== undefined && input.before <= since + 1))
					return { items: [], cursor: ceiling, timed_out: false, drained: false };
				const seqUpper = input.before !== undefined ? Math.min(ceiling, input.before - 1) : ceiling;
				const widePgWindow = isPg && seqUpper - since > 500;
				const visibleDeleted = sql`CASE WHEN updated_seq>${ceiling} THEN ${jsonInt(sql, sql("previous"), "deleted_at")} ELSE deleted_at END`;
				const visibleTags = sql`CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "tags")} ELSE ${on(sql, { sqlite: () => sql`tags`, pg: () => sql`tags::text`, mysql: () => sql`CAST(tags AS CHAR)` })} END`;
				const filters: Array<Statement.Fragment> = [sql`${visibleDeleted} IS NULL`];
				// On SQLite (zero network RTT), checking deleted topics once avoids correlated per-row topic scans.
				// On remote engines (PG/MySQL), keep everything in one round trip; with fixed ORDER BY + LIMIT,
				// NOT EXISTS only evaluates against the returned page.
				const deletedTopics = on(sql, {
					sqlite: () => true,
					pg: () => false,
					mysql: () => false,
				})
					? yield* sql`SELECT path FROM topics WHERE (updated_seq<=${ceiling} AND deleted_at IS NOT NULL) OR (updated_seq>${ceiling} AND previous IS NOT NULL AND ${jsonInt(sql, sql("previous"), "deleted_at")} IS NOT NULL)`.pipe(
							Effect.flatMap(deletedPathRows),
						)
					: null;
				if (deletedTopics === null || deletedTopics.length > 64) {
					filters.push(
						sql`NOT EXISTS(SELECT 1 FROM (${publishedTopics(sql, ceiling)}) t WHERE t.deleted_at IS NOT NULL AND (messages.topic=t.path OR ${isDescendant(sql, sql("messages.topic"), sql("t.path"))}))`,
					);
				} else if (deletedTopics.length > 0) {
					filters.push(sql`NOT (${sql.or(deletedTopics.map((row) => topicSubtree(sql, sql`topic`, row.path)))})`);
				}
				const topicMatch =
					input.topic === undefined
						? null
						: input.recursive
							? topicSubtree(sql, sql`topic`, input.topic)
							: sql`topic=${input.topic}`;
				// On PostgreSQL history reads (window > 500 seqs), drive GIN-indexed predicates through a narrow
				// MATERIALIZED disjoint UNION ALL CTE (projecting only `seq`) so generic plans never abandon the
				// GIN index for a backward `messages_seq` scan and never materialize 64 KB body/previous blobs.
				// Narrow incremental polls (<= 500 seqs) scan `messages_seq` directly without scanning history.
				const pgDriver = !widePgWindow
					? null
					: pgQueryExpr !== null
						? {
								kind: "q" as const,
								current: sql`body_tsv @@ ${pgQueryExpr} AND updated_seq<=${ceiling}`,
								previous: sql`previous_body_tsv @@ ${pgQueryExpr} AND updated_seq>${ceiling} AND previous IS NOT NULL`,
							}
						: input.tag !== undefined
							? {
									kind: "tag" as const,
									current: sql`tags @> jsonb_build_array(${input.tag}::text) AND updated_seq<=${ceiling}`,
									previous: sql`updated_seq>${ceiling} AND previous IS NOT NULL AND (previous::jsonb->'tags') @> jsonb_build_array(${input.tag}::text)`,
								}
							: targets.length > 0 && (topicMatch === null || input.all === true)
								? {
										kind: "mentions" as const,
										current: sql`(${sql.or(targets.map((target) => sql`(mentions::jsonb) @> jsonb_build_array(${target}::text)`))}) AND updated_seq<=${ceiling}`,
										previous: sql`updated_seq>${ceiling} AND previous IS NOT NULL AND (${sql.or(targets.map((target) => sql`(previous_mentions::jsonb) @> jsonb_build_array(${target}::text)`))})`,
									}
								: null;
				if (pgDriver === null) {
					filters.unshift(sql`seq>${since}`, sql`seq<=${ceiling}`);
					if (input.before !== undefined) filters.push(sql`seq<${input.before}`);
					if (pgQueryExpr !== null)
						filters.push(
							sql`((updated_seq<=${ceiling} AND body_tsv @@ ${pgQueryExpr}) OR (updated_seq>${ceiling} AND previous IS NOT NULL AND previous_body_tsv @@ ${pgQueryExpr}))`,
						);
				}
				const mentionsExpr = sql`CASE WHEN updated_seq>${ceiling} THEN previous_mentions ELSE mentions END`;
				const mentionMatch =
					targets.length === 0 || pgDriver?.kind === "mentions"
						? null
						: sql.or(targets.map((target) => jsonArrayHas(sql, mentionsExpr, target)));
				if (topicMatch !== null && mentionMatch !== null)
					filters.push(
						input.all === true ? sql`(${topicMatch} AND ${mentionMatch})` : sql`(${topicMatch} OR ${mentionMatch})`,
					);
				else if (topicMatch !== null) filters.push(topicMatch);
				else if (mentionMatch !== null) filters.push(mentionMatch);
				if (excluded.length > 0) filters.push(sql`instance NOT IN ${sql.in(excluded)}`);
				if (input.agent !== undefined) filters.push(sql`agent=${input.agent}`);
				if (input.tag !== undefined && pgDriver?.kind !== "tag")
					filters.push(jsonArrayHas(sql, visibleTags, input.tag));
				if (bodyMatch !== null) filters.push(bodyMatch);
				const seqBounds: Array<Statement.Fragment> = [sql`seq>${since}`, sql`seq<=${ceiling}`];
				if (input.before !== undefined) seqBounds.push(sql`seq<${input.before}`);
				const items = yield* (
					pgDriver !== null
						? sql`WITH matched AS MATERIALIZED (
   SELECT seq FROM messages WHERE ${pgDriver.current}
   UNION ALL
   SELECT seq FROM messages WHERE ${pgDriver.previous}
   )
   SELECT messages.id,messages.seq,messages.topic,messages.agent,messages.instance,messages.created_at,
   CASE WHEN messages.updated_seq>${ceiling} THEN ${jsonText(sql, sql("messages.previous"), "body")} ELSE messages.body END AS body,
   ${visibleTags} AS tags,
   CASE WHEN messages.updated_seq>${ceiling} THEN ${jsonText(sql, sql("messages.previous"), "meta")} ELSE messages.meta::text END AS meta,
   CASE WHEN messages.updated_seq>${ceiling} THEN ${jsonInt(sql, sql("messages.previous"), "edited_at")} ELSE messages.edited_at END AS edited_at,
   ${visibleDeleted} AS deleted_at
   FROM (SELECT seq FROM matched WHERE ${sql.and(seqBounds)} ORDER BY seq ${input.newest ? sql`DESC` : sql`ASC`}) m
   JOIN messages ON messages.seq=m.seq
   WHERE ${sql.and(filters)}
   ORDER BY messages.seq ${input.newest ? sql`DESC` : sql`ASC`} LIMIT ${input.limit + 1}`
						: sql`SELECT id,seq,topic,agent,instance,created_at,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "body")} ELSE body END AS body,
   ${visibleTags} AS tags,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "meta")} ELSE ${on(sql, { sqlite: () => sql`meta`, pg: () => sql`meta::text`, mysql: () => sql`CAST(meta AS CHAR)` })} END AS meta,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonInt(sql, sql("previous"), "edited_at")} ELSE edited_at END AS edited_at,
   ${visibleDeleted} AS deleted_at
   FROM messages WHERE ${sql.and(filters)}
   ORDER BY seq ${input.newest ? sql`DESC` : sql`ASC`} LIMIT ${input.limit + 1}`
				).pipe(Effect.flatMap(messageRows));
				const page = items.slice(0, input.limit);
				const cursor = input.newest || items.length <= input.limit ? ceiling : (page.at(-1)?.seq ?? since);
				return { items: input.newest ? page.reverse() : page, cursor, timed_out: false, drained: false };
			}),
		);
	const get = (id: string) =>
		read((ceiling) =>
			Effect.gen(function* () {
				const rows =
					yield* sql`WITH visible_messages AS (${publishedMessages(sql, ceiling)}) SELECT * FROM visible_messages WHERE id=${id} AND deleted_at IS NULL`.pipe(
						Effect.flatMap(messageRows),
					);
				if (!rows[0]) return yield* new KernelError({ code: "message_not_found" });
				return rows[0];
			}),
		);
	return {
		create,
		moveTopic: (identity: Identity, from: string, to: string, pages: PageMoveIO, key?: string) =>
			moveTopic(sql, mutate, boot, identity, from, to, pages, key),
		read,
		topic: (
			identity: Identity,
			path: string,
			input: typeof TopicMetaInput.Type | typeof TopicArchiveInput.Type,
			key?: string,
		) => mutateTopic(sql, mutate, boot, identity, path, input, key),
		get,
		update: (identity: Identity, id: string, input: typeof MessagePatch.Type, key?: string) =>
			mutateMessage(sql, mutate, boot, identity, id, input, key),
		remove: (identity: Identity, id: string, key?: string) => mutateMessage(sql, mutate, boot, identity, id, null, key),
		list,
		mark: (identity: Identity, input: { readonly topic: string; readonly seq: number }) =>
			markRead(sql, mutate, identity, input),
	};
};
const make = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const boot = yield* BootChannel;
	const crypto = yield* Crypto.Crypto;
	const publication = yield* Publication;
	return { ...publication, ...makeMessages(sql, publication, boot, crypto, yield* mysqlSearchConfig(sql)) };
});
export class Messages extends Context.Service<Messages, Effect.Success<typeof make>>()("comms/server/Messages") {}
export const layer = Layer.effect(Messages, make);
