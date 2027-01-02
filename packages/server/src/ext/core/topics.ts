import { isDescendant, jsonInt, jsonText, on } from "@comms/storage/dialect";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, type Statement } from "effect/unstable/sql";
import { KernelError } from "../../kernel/boot-channel.ts";

import { Messages } from "./messages.ts";
import { decodeStoredMessages, parseJsonObject } from "./stored-message.ts";
import { topicPathDetail, validTopic } from "./topic-path.ts";
import type { Identity } from "../../kernel/identity.ts";
import { publishedTopics } from "./published-topics.ts";
import { Pages } from "./pages.ts";

const PublishedTopic = Schema.Struct({
	path: Schema.String,
	name: Schema.String,
	meta: Schema.fromJsonString(Schema.JsonObject),
	archived_at: Schema.NullOr(Schema.Int),
	deleted_at: Schema.NullOr(Schema.Int),
});
const PublishedTopicsSchema = Schema.decodeUnknownEffect(Schema.Array(PublishedTopic));
const TopicActivitySchema = Schema.decodeUnknownEffect(
	Schema.Array(Schema.Struct({ topic: Schema.String, last_seq: Schema.Int, unread: Schema.Int })),
);
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const PublishedTopics = (rows: ReadonlyArray<unknown>) => {
	const out: Array<typeof PublishedTopic.Type> = [];
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!isRecord(row)) return PublishedTopicsSchema(rows);
		const path = row.path;
		const name = row.name;
		const archived_at = row.archived_at;
		const deleted_at = row.deleted_at;
		const rawMeta = row.meta;
		if (
			typeof path !== "string" ||
			typeof name !== "string" ||
			(archived_at !== null && (typeof archived_at !== "number" || !Number.isSafeInteger(archived_at))) ||
			(deleted_at !== null && (typeof deleted_at !== "number" || !Number.isSafeInteger(deleted_at))) ||
			typeof rawMeta !== "string"
		)
			return PublishedTopicsSchema(rows);
		const meta = parseJsonObject(rawMeta);
		if (meta === null) return PublishedTopicsSchema(rows);
		out.push({ path, name, meta, archived_at, deleted_at });
	}
	return Effect.succeed<ReadonlyArray<typeof PublishedTopic.Type>>(out);
};
const TopicActivity = (rows: ReadonlyArray<unknown>) => {
	const out: Array<{ readonly topic: string; readonly last_seq: number; readonly unread: number }> = [];
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!isRecord(row)) return TopicActivitySchema(rows);
		const topic = row.topic;
		const last_seq = row.last_seq;
		const unread = row.unread;
		if (
			typeof topic !== "string" ||
			typeof last_seq !== "number" ||
			!Number.isSafeInteger(last_seq) ||
			typeof unread !== "number" ||
			!Number.isSafeInteger(unread)
		)
			return TopicActivitySchema(rows);
		out.push({ topic, last_seq, unread });
	}
	return Effect.succeed<ReadonlyArray<{ readonly topic: string; readonly last_seq: number; readonly unread: number }>>(
		out,
	);
};
const PendingMoveRows = Schema.decodeUnknownEffect(
	Schema.Array(Schema.Struct({ from_path: Schema.String, to_path: Schema.String })),
);
const RecentMessages = decodeStoredMessages;
/** The path itself and every ancestor, exactly the paths `isDescendant` or equality would match. */
const lineage = (path: string) => [path, ...Array.from(path.matchAll(/\//g), (match) => path.slice(0, match.index))];
const covered = (path: string, roots: ReadonlySet<string>) => lineage(path).some((ancestor) => roots.has(ancestor));
const subtreeMatch = (sql: SqlClient.SqlClient, column: Statement.Fragment, prefix: string) =>
	on(sql, {
		sqlite: () => sql`(${column}=${prefix} OR (${column}>=${`${prefix}/`} AND ${column}<${`${prefix}0`}))`,
		pg: () => sql`(${column}=${prefix} OR ${isDescendant(sql, column, prefix)})`,
		mysql: () => sql`(${column}=${prefix} OR ${isDescendant(sql, column, prefix)})`,
	});
export const makeTopics = (sql: SqlClient.SqlClient, read: Messages["Service"]["read"], pages: Pages["Service"]) => {
	const detail = (identity: Identity, path: string, depth = 1, archived = false) =>
		read((ceiling) =>
			Effect.gen(function* () {
				if (path !== "" && !validTopic(path))
					return yield* new KernelError({ code: "input_invalid", detail: topicPathDetail("path") });
				const topics =
					yield* sql`WITH visible_topics AS (${publishedTopics(sql, ceiling)}) SELECT path,name,meta,archived_at,deleted_at FROM visible_topics`.pipe(
						Effect.flatMap(PublishedTopics),
					);
				const deletedTopics = topics.filter((row) => row.deleted_at !== null);
				const archivedTopics = topics.filter((row) => row.archived_at !== null);
				const deleted = new Set(deletedTopics.map((row) => row.path));
				const archivedPaths = new Set(archivedTopics.map((row) => row.path));
				if (covered(path, deleted)) return yield* new KernelError({ code: "topic_not_found" });
				const rawMoves = yield* sql`SELECT from_path,to_path FROM topic_page_continuations WHERE completed=0`;
				const pendingMoves = rawMoves.length === 0 ? [] : yield* PendingMoveRows(rawMoves);
				// Compute each topic's max seq via loose index skip-scan (SQLite) or covering index GROUP BY (PG/MySQL),
				// then count unread rows only for topics where last_seq > mark via covering/range scans.
				// Root and subtree reads are separate statements: a parameterized `path=''` test leaves a cached
				// generic plan guessing at the row count, which on PostgreSQL chose a spilling sort.
				const scope = (column: string) => (path === "" ? sql`1=1` : subtreeMatch(sql, sql`${sql(column)}`, path));
				const topicMax = on(sql, {
					sqlite: () =>
						path === ""
							? sql`WITH RECURSIVE topic_scan(topic) AS (
								SELECT MIN(topic) FROM messages
								UNION ALL
								SELECT (SELECT MIN(topic) FROM messages WHERE topic>topic_scan.topic) FROM topic_scan WHERE topic_scan.topic IS NOT NULL
							),
							topic_max AS (
								SELECT topic, (SELECT MAX(seq) FROM messages WHERE topic=topic_scan.topic AND seq<=${ceiling}) AS last_seq
								FROM topic_scan WHERE topic IS NOT NULL
							)`
							: sql`WITH RECURSIVE sub_scan(topic) AS (
								SELECT MIN(topic) FROM messages WHERE topic>=${`${path}/`} AND topic<${`${path}0`}
								UNION ALL
								SELECT (SELECT MIN(topic) FROM messages WHERE topic>sub_scan.topic AND topic<${`${path}0`})
								FROM sub_scan WHERE sub_scan.topic IS NOT NULL
							),
							topic_scan(topic) AS (
								SELECT ${path} WHERE EXISTS(SELECT 1 FROM messages WHERE topic=${path})
								UNION ALL
								SELECT topic FROM sub_scan WHERE topic IS NOT NULL
							),
							topic_max AS (
								SELECT topic, (SELECT MAX(seq) FROM messages WHERE topic=topic_scan.topic AND seq<=${ceiling}) AS last_seq
								FROM topic_scan
							)`,
					pg: () =>
						path === ""
							? sql`WITH RECURSIVE topic_scan(topic) AS (
								SELECT MIN(topic) FROM messages
								UNION ALL
								SELECT (SELECT MIN(topic) FROM messages WHERE topic>topic_scan.topic) FROM topic_scan WHERE topic_scan.topic IS NOT NULL
							),
							topic_max AS (
								SELECT topic, (SELECT MAX(seq) FROM messages WHERE topic=topic_scan.topic AND seq<=${ceiling}) AS last_seq
								FROM topic_scan WHERE topic IS NOT NULL
							),
							unpublished AS MATERIALIZED (
								SELECT topic, seq FROM messages
								WHERE updated_seq>${ceiling} AND previous IS NOT NULL AND seq<=${ceiling}
									AND ${jsonInt(sql, sql("previous"), "deleted_at")} IS NULL
							)`
							: sql`WITH topic_max AS (
								SELECT topic, MAX(seq) AS last_seq FROM messages WHERE seq<=${ceiling} AND ${scope("topic")} GROUP BY topic
							),
							unpublished AS MATERIALIZED (
								SELECT topic, seq FROM messages
								WHERE updated_seq>${ceiling} AND previous IS NOT NULL AND seq<=${ceiling}
									AND ${scope("topic")} AND ${jsonInt(sql, sql("previous"), "deleted_at")} IS NULL
							)`,
					mysql: () =>
						sql`WITH topic_max AS (
							SELECT topic, MAX(seq) AS last_seq FROM messages WHERE seq<=${ceiling} AND ${scope("topic")} GROUP BY topic
						)`,
				});
				const unreadCount = on(sql, {
					sqlite: () =>
						sql`(SELECT COUNT(*) FROM messages msg
      WHERE msg.topic=m.topic AND msg.seq>m.mark AND msg.seq<=${ceiling}
       AND (CASE WHEN msg.updated_seq>${ceiling} THEN ${jsonInt(sql, sql("msg.previous"), "deleted_at")} ELSE msg.deleted_at END) IS NULL)`,
					pg: () =>
						sql`((SELECT COUNT(*) FROM messages msg
      WHERE msg.topic=m.topic AND msg.seq>m.mark AND msg.seq<=${ceiling}
       AND msg.updated_seq<=${ceiling} AND msg.deleted_at IS NULL)
     + (SELECT COUNT(*) FROM unpublished u WHERE u.topic=m.topic AND u.seq>m.mark))`,
					mysql: () =>
						sql`(SELECT COUNT(*) FROM messages msg
      WHERE msg.topic=m.topic AND msg.seq>m.mark AND msg.seq<=${ceiling}
       AND (CASE WHEN msg.updated_seq>${ceiling} THEN ${jsonInt(sql, sql("msg.previous"), "deleted_at")} ELSE msg.deleted_at END) IS NULL)`,
				});
				// Overlap the filesystem walk of /data/pages with the SQL activity rollup so disk stats add zero wall time.
				const [page, activity] = yield* Effect.all(
					[
						pages.topic(path, depth, [...deleted], pendingMoves),
						sql`${topicMax},
   marks AS (
    SELECT t.topic, t.last_seq, COALESCE(MAX(r.seq), 0) AS mark
    FROM topic_max t
    LEFT JOIN ${sql("reads")} r ON r.instance=${identity.instance} AND (r.topic='' OR r.topic=t.topic OR ${isDescendant(sql, sql("t.topic"), sql("r.topic"))})
    WHERE t.last_seq IS NOT NULL
    GROUP BY t.topic, t.last_seq
   )
   SELECT m.topic, m.last_seq,
    CASE WHEN m.last_seq<=m.mark THEN 0
     ELSE ${unreadCount}
    END AS unread
   FROM marks m`.pipe(Effect.flatMap(TopicActivity)),
					],
					{ concurrency: 2 },
				);
				const lastSeq = new Map<string, number>();
				const unread = new Map<string, number>();
				for (const group of activity) {
					// Messages under a deleted topic are not published; under an archived one they are never unread.
					if (covered(group.topic, deleted)) continue;
					const counted = !covered(group.topic, archivedPaths);
					for (const ancestor of lineage(group.topic)) {
						lastSeq.set(ancestor, Math.max(lastSeq.get(ancestor) ?? 0, group.last_seq));
						if (counted) unread.set(ancestor, (unread.get(ancestor) ?? 0) + group.unread);
					}
				}
				const rows = topics
					.filter(
						(row) =>
							!covered(row.path, deleted) &&
							(path === "" || row.path === path || row.path.startsWith(`${path}/`)) &&
							(archived || row.path === path || !covered(row.path, archivedPaths)),
					)
					.map((row) => ({
						path: row.path,
						name: row.name,
						meta: row.meta,
						archived_at: row.archived_at,
						last_seq: lastSeq.get(row.path) ?? 0,
						unread: unread.get(row.path) ?? 0,
					}));
				const visible = [...rows];
				const visiblePaths = new Set(visible.map((row) => row.path));
				for (const directory of page.directories) {
					if (
						visiblePaths.has(directory) ||
						covered(directory, deleted) ||
						(!archived && covered(directory, archivedPaths))
					)
						continue;
					visiblePaths.add(directory);
					visible.push({
						path: directory,
						name: directory.split("/").at(-1) ?? directory,
						meta: {},
						last_seq: 0,
						unread: 0,
						archived_at: null,
					});
				}
				visible.sort((a, b) => b.last_seq - a.last_seq || a.path.localeCompare(b.path));
				const own = visible.find((row) => row.path === path);
				if (path !== "" && !own && !page.exists) return yield* new KernelError({ code: "topic_not_found" });
				const segments = path === "" ? 0 : path.split("/").length;
				const subtopics = visible.filter((row) => row.path !== path && row.path.split("/").length <= segments + depth);
				const visibleDeleted = sql`CASE WHEN updated_seq>${ceiling} THEN ${jsonInt(sql, sql("previous"), "deleted_at")} ELSE deleted_at END`;
				const recentFilters: Array<Statement.Fragment> = [sql`seq<=${ceiling}`, sql`${visibleDeleted} IS NULL`];
				if (path !== "") {
					recentFilters.push(sql`topic=${path}`);
				} else {
					const excludedRoots = [...new Set([...deleted, ...archivedPaths])];
					if (excludedRoots.length > 0 && excludedRoots.length <= 64) {
						recentFilters.push(sql`NOT (${sql.or(excludedRoots.map((root) => subtreeMatch(sql, sql`topic`, root)))})`);
					} else if (excludedRoots.length > 64) {
						recentFilters.push(
							sql`NOT EXISTS(SELECT 1 FROM (${publishedTopics(sql, ceiling)}) t WHERE (t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL) AND (messages.topic=t.path OR ${isDescendant(sql, sql("messages.topic"), sql("t.path"))}))`,
						);
					}
				}
				const recent = yield* sql`SELECT id,seq,topic,agent,instance,created_at,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "body")} ELSE body END AS body,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "tags")} ELSE ${on(sql, { sqlite: () => sql`tags`, pg: () => sql`tags::text`, mysql: () => sql`CAST(tags AS CHAR)` })} END AS tags,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonText(sql, sql("previous"), "meta")} ELSE ${on(sql, { sqlite: () => sql`meta`, pg: () => sql`meta::text`, mysql: () => sql`CAST(meta AS CHAR)` })} END AS meta,
   CASE WHEN updated_seq>${ceiling} THEN ${jsonInt(sql, sql("previous"), "edited_at")} ELSE edited_at END AS edited_at,
   ${visibleDeleted} AS deleted_at
   FROM messages WHERE ${sql.and(recentFilters)} ORDER BY seq DESC LIMIT 100`.pipe(Effect.flatMap(RecentMessages));
				return {
					path,
					meta: own?.meta ?? {},
					archived_at: own?.archived_at ?? null,
					archived_root:
						archivedTopics
							.filter((row) => path === row.path || path.startsWith(`${row.path}/`))
							.sort((left, right) => left.path.length - right.path.length)[0]?.path ?? null,
					subtopics,
					messages: [...recent].reverse(),
					fence: ceiling,
					unread:
						own?.unread ?? rows.filter((row) => !row.path.includes("/")).reduce((sum, row) => sum + row.unread, 0),
					index: page.index,
					pages: page.pages,
				};
			}),
		);
	return { detail };
};
const make = Effect.gen(function* () {
	return makeTopics(yield* SqlClient.SqlClient, (yield* Messages).read, yield* Pages);
});
export class Topics extends Context.Service<Topics, Effect.Success<typeof make>>()("comms/server/Topics") {}
export const layer = Layer.effect(Topics, make);
