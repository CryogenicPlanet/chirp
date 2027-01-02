import { strict as assert } from "node:assert";
import { BunServices } from "@effect/platform-bun";
import { Crypto, Effect, FileSystem, Layer } from "effect";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient } from "effect/unstable/sql";
import { readTransaction } from "@comms/storage/dialect";
import { testStore } from "./test-store.ts";
import { initialize } from "../../src/ext/core/schema.ts";
import { initializeRemoteKernelSchema } from "../../src/kernel/schema.ts";
import { BootChannel } from "../../src/kernel/boot-channel.ts";
import { makeMessages } from "../../src/ext/core/messages.ts";
import { makeTopics } from "../../src/ext/core/topics.ts";
import { Pages, layer as pagesLayer } from "../../src/ext/core/pages.ts";

const epoch = "pg-query-plans";
const unavailable = () => Effect.die("Unexpected boot call");
const boot: BootChannel["Service"] = {
	epoch,
	filename: null,
	store: { _tag: "file", filename: "/unused/app.db" },
	generation: 1,
	backup: unavailable(),
	fence: unavailable(),
	changed: unavailable,
	events: unavailable,
	reserve: unavailable,
	append: unavailable,
	abort: unavailable,
};

const planText = (rows: ReadonlyArray<Record<string, unknown>>) =>
	rows.map((row) => String(row["QUERY PLAN"] ?? "")).join("\n");

await Effect.runPromise(
	Effect.gen(function* () {
		const sql = yield* testStore({
			engine: "pglite",
			config: undefined,
			database: "unused",
			tables: [],
		});
		const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "comms-pg-plans-" });
		const pagesDir = `${root}/pages`;
		const ceiling = 3000;
		yield* Effect.gen(function* () {
			yield* sql`CREATE TABLE kernel_writer(singleton INTEGER PRIMARY KEY,epoch VARCHAR(64) NOT NULL)`;
			yield* sql`INSERT INTO kernel_writer VALUES(1,${epoch})`;
			yield* sql`CREATE TABLE mutation_batches(id VARCHAR(128) PRIMARY KEY,from_seq BIGINT,to_seq BIGINT,count BIGINT)`;
			yield* sql`CREATE TABLE outbox(seq BIGINT PRIMARY KEY,transaction_id VARCHAR(128),event TEXT,shipped_at BIGINT)`;
			yield* initializeRemoteKernelSchema(sql, epoch);
			yield* initialize;

			// Seed 30 topics and 3,000 messages with rare search terms, tags, mentions, and unpublished edits.
			const topics: Array<{
				readonly path: string;
				readonly parent: string | null;
				readonly name: string;
				readonly meta: string;
				readonly last_seq: number;
				readonly created_at: number;
				readonly updated_seq: number;
				readonly archived_at: number | null;
				readonly deleted_at: number | null;
				readonly previous: string | null;
			}> = Array.from({ length: 30 }, (_, index) => ({
				path: `t/${String(index).padStart(2, "0")}`,
				parent: "t",
				name: String(index).padStart(2, "0"),
				meta: "{}",
				last_seq: ceiling,
				created_at: 1,
				updated_seq: 1,
				archived_at: null,
				deleted_at: null,
				previous: null,
			}));
			topics.unshift({
				path: "t",
				parent: null,
				name: "t",
				meta: "{}",
				last_seq: ceiling,
				created_at: 1,
				updated_seq: 1,
				archived_at: null,
				deleted_at: null,
				previous: null,
			});
			yield* sql`INSERT INTO topics ${sql.insert(topics)}`;

			const rows = Array.from({ length: ceiling }, (_, index) => {
				const seq = index + 1;
				const topic = `t/${String(index % 30).padStart(2, "0")}`;
				const rareSearch = seq === 500 || seq === 2500;
				const rareTag = seq === 700 || seq === 2600;
				const rareMention = seq === 900 || seq === 2700;
				const body = rareSearch
					? `needleword deployment note ${seq}`
					: rareMention
						? `ping @rarebot about ${seq}`
						: `ordinary board traffic message number ${seq} with filler words`;
				const tags = rareTag ? '["raretag"]' : '["general"]';
				const mentions = rareMention ? '["@rarebot"]' : "[]";
				// Unpublished edits (updated_seq > ceiling) test both directions:
				// - seq 1200: published image matched needleword / raretag / @rarebot, current edit removed them.
				// - seq 1201: published image did NOT match, current edit added them (must stay invisible!).
				if (seq === 1200) {
					return {
						id: `m_${seq}`,
						seq,
						topic,
						agent: "alice",
						instance: "inst-a",
						body: "rewritten ordinary text",
						tags: '["general"]',
						meta: "{}",
						created_at: seq,
						edited_at: seq,
						deleted_at: null,
						updated_seq: ceiling + 1,
						previous: JSON.stringify({
							body: "published needleword @rarebot",
							tags: ["raretag"],
							meta: {},
							edited_at: null,
							deleted_at: null,
						}),
						mentions: "[]",
						previous_mentions: '["@rarebot"]',
					};
				}
				if (seq === 1201) {
					return {
						id: `m_${seq}`,
						seq,
						topic,
						agent: "alice",
						instance: "inst-a",
						body: "unpublished needleword @rarebot",
						tags: '["raretag"]',
						meta: "{}",
						created_at: seq,
						edited_at: seq,
						deleted_at: null,
						updated_seq: ceiling + 2,
						previous: JSON.stringify({
							body: "published ordinary text",
							tags: ["general"],
							meta: {},
							edited_at: null,
							deleted_at: null,
						}),
						mentions: '["@rarebot"]',
						previous_mentions: "[]",
					};
				}
				return {
					id: `m_${seq}`,
					seq,
					topic,
					agent: "alice",
					instance: "inst-a",
					body,
					tags,
					meta: "{}",
					created_at: seq,
					edited_at: null,
					deleted_at: null,
					updated_seq: seq,
					previous: null,
					mentions,
					previous_mentions: "[]",
				};
			});
			for (let start = 0; start < rows.length; start += 500)
				yield* sql`INSERT INTO messages ${sql.insert(rows.slice(start, start + 500))}`;
			yield* sql`INSERT INTO ${sql("reads")} VALUES('reader-1','',2950)`;
			yield* sql.unsafe("VACUUM ANALYZE messages");
			yield* sql.unsafe("VACUUM ANALYZE topics");
			yield* sql.unsafe("SET plan_cache_mode = force_generic_plan");

			const originalUnsafe = sql.unsafe.bind(sql);
			const read = <A, E, R>(fn: (at: number) => Effect.Effect<A, E, R>) => readTransaction(sql, fn(ceiling));
			const crypto = yield* Crypto.Crypto;
			const messages = makeMessages(
				sql,
				{
					read,
					mutate: unavailable,
				},
				boot,
				crypto,
			);
			const pages = yield* Pages;
			const topicsApi = makeTopics(sql, read, pages);
			const identity = { agent: "reader", instance: "reader-1", request: "req-1", kind: "agent" as const };

			// Verify exact published visibility (including unpublished edits at seq 1200 and 1201).
			const searchResult = yield* messages.list({
				q: "needleword",
				since: 0,
				limit: 50,
				recursive: true,
				newest: false,
			});
			assert.deepEqual(
				searchResult.items.map((item) => item.seq),
				[500, 1200, 2500],
			);
			assert.equal(searchResult.items[1]?.body, "published needleword @rarebot");

			const tagResult = yield* messages.list({ tag: "raretag", since: 0, limit: 50, recursive: true, newest: false });
			assert.deepEqual(
				tagResult.items.map((item) => item.seq),
				[700, 1200, 2600],
			);
			assert.deepEqual(tagResult.items[1]?.tags, ["raretag"]);

			const mentionResult = yield* messages.list({
				mentions: ["@rarebot"],
				since: 0,
				limit: 50,
				recursive: true,
				newest: false,
			});
			assert.deepEqual(
				mentionResult.items.map((item) => item.seq),
				[900, 1200, 2700],
			);

			// Narrow incremental poll (<= 500 seqs) uses the direct seq-range path and still matches accurately.
			const narrowSearch = yield* messages.list({
				q: "needleword",
				since: 2490,
				limit: 50,
				recursive: true,
				newest: false,
			});
			assert.deepEqual(
				narrowSearch.items.map((item) => item.seq),
				[2500],
			);

			const topicDetail = yield* topicsApi.detail(identity, "", 2, false);
			assert.equal(topicDetail.unread, 50);

			// Verify generic plans on prepared statements use narrow GIN Bitmap Index Scans + Nested Loop and covering Index Only Scan.
			yield* originalUnsafe(`PREPARE p_search (bigint, text, bigint, bigint) AS
				WITH matched AS MATERIALIZED (
					SELECT seq FROM messages WHERE body_tsv @@ plainto_tsquery('simple', $2) AND updated_seq <= $1
					UNION ALL
					SELECT seq FROM messages WHERE previous_body_tsv @@ plainto_tsquery('simple', $2) AND updated_seq > $1 AND previous IS NOT NULL
				)
				SELECT messages.id,messages.seq
				FROM (SELECT seq FROM matched WHERE seq > $3 AND seq <= $1 ORDER BY seq DESC) m
				JOIN messages ON messages.seq = m.seq
				ORDER BY messages.seq DESC LIMIT $4`);
			const searchPlan = planText(
				yield* originalUnsafe<Record<string, unknown>>("EXPLAIN EXECUTE p_search(3000, 'needleword', 0, 51)"),
			);
			assert.ok(searchPlan.includes("Bitmap Index Scan on messages_body_tsv"), searchPlan);
			assert.ok(searchPlan.includes("Nested Loop"), searchPlan);
			assert.ok(!searchPlan.includes("Seq Scan on messages"), searchPlan);

			yield* originalUnsafe(`PREPARE p_tag (bigint, text, bigint, bigint) AS
				WITH matched AS MATERIALIZED (
					SELECT seq FROM messages WHERE tags @> jsonb_build_array($2::text) AND updated_seq <= $1
					UNION ALL
					SELECT seq FROM messages WHERE updated_seq > $1 AND previous IS NOT NULL AND (previous::jsonb->'tags') @> jsonb_build_array($2::text)
				)
				SELECT messages.id,messages.seq
				FROM (SELECT seq FROM matched WHERE seq > $3 AND seq <= $1 ORDER BY seq DESC) m
				JOIN messages ON messages.seq = m.seq
				ORDER BY messages.seq DESC LIMIT $4`);
			const tagPlan = planText(
				yield* originalUnsafe<Record<string, unknown>>("EXPLAIN EXECUTE p_tag(3000, 'raretag', 0, 51)"),
			);
			assert.ok(tagPlan.includes("Bitmap Index Scan on messages_tags_gin"), tagPlan);
			assert.ok(tagPlan.includes("messages_updated_seq_previous"), tagPlan);
			assert.ok(tagPlan.includes("Nested Loop"), tagPlan);

			yield* originalUnsafe(`PREPARE p_mention (bigint, text, bigint, bigint) AS
				WITH matched AS MATERIALIZED (
					SELECT seq FROM messages WHERE (mentions::jsonb) @> jsonb_build_array($2::text) AND updated_seq <= $1
					UNION ALL
					SELECT seq FROM messages WHERE updated_seq > $1 AND previous IS NOT NULL AND (previous_mentions::jsonb) @> jsonb_build_array($2::text)
				)
				SELECT messages.id,messages.seq
				FROM (SELECT seq FROM matched WHERE seq > $3 AND seq <= $1 ORDER BY seq DESC) m
				JOIN messages ON messages.seq = m.seq
				ORDER BY messages.seq DESC LIMIT $4`);
			const mentionPlan = planText(
				yield* originalUnsafe<Record<string, unknown>>("EXPLAIN EXECUTE p_mention(3000, '@rarebot', 0, 51)"),
			);
			assert.ok(mentionPlan.includes("Bitmap Index Scan on messages_mentions_gin"), mentionPlan);
			assert.ok(mentionPlan.includes("messages_updated_seq_previous"), mentionPlan);
			assert.ok(mentionPlan.includes("Nested Loop"), mentionPlan);

			yield* originalUnsafe(`PREPARE p_topics (bigint, text) AS
				WITH RECURSIVE topic_scan(topic) AS (
					SELECT MIN(topic) FROM messages
					UNION ALL
					SELECT (SELECT MIN(topic) FROM messages WHERE topic > topic_scan.topic) FROM topic_scan WHERE topic_scan.topic IS NOT NULL
				),
				topic_max AS (
					SELECT topic, (SELECT MAX(seq) FROM messages WHERE topic=topic_scan.topic AND seq<=$1) AS last_seq
					FROM topic_scan WHERE topic IS NOT NULL
				),
				unpublished AS MATERIALIZED (
					SELECT topic, seq FROM messages
					WHERE updated_seq>$1 AND previous IS NOT NULL AND seq<=$1 AND (previous::jsonb->>'deleted_at')::bigint IS NULL
				),
				marks AS (
					SELECT t.topic, t.last_seq, COALESCE(MAX(r.seq), 0) AS mark
					FROM topic_max t
					LEFT JOIN reads r ON r.instance=$2 AND (r.topic='' OR r.topic=t.topic OR starts_with(t.topic, r.topic || '/'))
					WHERE t.last_seq IS NOT NULL
					GROUP BY t.topic, t.last_seq
				)
				SELECT m.topic, m.last_seq,
					CASE WHEN m.last_seq<=m.mark THEN 0
					ELSE (SELECT COUNT(*) FROM messages msg WHERE msg.topic=m.topic AND msg.seq>m.mark AND msg.seq<=$1 AND msg.updated_seq<=$1 AND msg.deleted_at IS NULL)
						+ (SELECT COUNT(*) FROM unpublished u WHERE u.topic=m.topic AND u.seq>m.mark)
					END AS unread
				FROM marks m`);
			const topicsPlan = planText(
				yield* originalUnsafe<Record<string, unknown>>("EXPLAIN EXECUTE p_topics(3000, 'reader-1')"),
			);
			assert.ok(topicsPlan.includes("Index Only Scan using messages_topic_seq_cover"), topicsPlan);
			assert.ok(topicsPlan.includes("messages_updated_seq_previous"), topicsPlan);
		}).pipe(
			Effect.provide(pagesLayer(pagesDir)),
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(BootChannel, boot),
		);
	}).pipe(Effect.provide(Layer.merge(BunServices.layer, Reactivity.layer)), Effect.scoped),
);
process.stdout.write("PG_QUERY_PLANS_VERIFIED\n");
