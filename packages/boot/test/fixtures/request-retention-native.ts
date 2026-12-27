import { strict as assert } from "node:assert";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { advisoryClientLayer } from "@comms/storage/remote-client";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { Clock, Console, Effect, FileSystem, Redacted, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { eventTables } from "../../src/boot-event-tables.ts";
import { initializeBootSchema } from "../../src/boot-schema.ts";
import { makeEventStorage, makeRequestRetention } from "../../src/event-storage.ts";

const Settings = Schema.Struct({
	host: Schema.String,
	port: Schema.Int,
	database: Schema.String,
	username: Schema.String,
	password: Schema.String,
});
const day = 86_400_000;
const main = Effect.gen(function* () {
	const [engine, directory] = process.argv.slice(2);
	const layer =
		engine === "sqlite"
			? SqliteClient.layer({ filename: ":memory:", disableWAL: true })
			: yield* Effect.gen(function* () {
					if (!directory || (engine !== "pg" && engine !== "mysql"))
						return yield* Effect.die("Missing native configuration");
					const settings = yield* (yield* FileSystem.FileSystem)
						.readFileString(`${directory}/${engine}-initialize-boot.json`)
						.pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Settings))));
					if (settings.database !== "comms_initialize_boot") return yield* Effect.die("Refusing non-disposable store");
					return advisoryClientLayer({
						connection: { ...settings, password: Redacted.make(settings.password), engine, tls: false },
					});
				});
	yield* Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		if (engine === "pg" || engine === "mysql") {
			for (const table of eventTables(sql, engine)) {
				const [ddl] = table.run.compile();
				yield* sql.unsafe(ddl.replace("CREATE TABLE", "CREATE TEMPORARY TABLE"));
			}
			yield* sql.unsafe(
				engine === "pg"
					? "CREATE TEMPORARY TABLE settings (key text PRIMARY KEY, value text NOT NULL)"
					: "CREATE TEMPORARY TABLE settings (`key` varchar(255) PRIMARY KEY, value longtext NOT NULL)",
			);
			yield* sql`INSERT INTO seq (singleton,${sql("next")},published_through) VALUES(1,1,0)`;
		} else yield* initializeBootSchema;
		const now = yield* Clock.currentTimeMillis;
		const insert = (seq: number, type: string, age: number) =>
			sql`INSERT INTO events(seq,event) VALUES(${seq},${JSON.stringify({ seq, at: now - age, type })})`;
		const kept = sql`SELECT seq FROM events ORDER BY seq`.pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ seq: Schema.Int })))),
			Effect.map((rows) => rows.map((row) => row.seq)),
		);
		// Sequences 1 and 9000 are old lifecycle events. The old requests span more than one pass of 8,192 sequences.
		const requests = [2, 1024, 1025, 8192, 8193, 8999];
		yield* insert(1, "generation.live", 30 * day);
		yield* insert(9000, "generation.live", 30 * day);
		yield* Effect.forEach(requests, (seq) => insert(seq, "http.request", 15 * day), { discard: true });
		yield* insert(9001, "http.request", 13 * day);
		// Old, but not published yet.
		yield* insert(9002, "http.request", 15 * day);
		yield* sql`UPDATE seq SET published_through=9001`;

		// Built again before every pass, as after a restart.
		const prune = Effect.gen(function* () {
			if (engine === "sqlite") return yield* yield* makeRequestRetention;
			const storage = yield* makeEventStorage(Effect.die("Local volume cannot measure remote capacity"));
			yield* storage.admit;
			assert.deepEqual(yield* storage.status, { status: "unknown", reason: "remote_capacity_unavailable" });
			return yield* storage.prune;
		});
		yield* prune;
		assert.deepEqual(yield* kept, [1, 8193, 8999, 9000, 9001, 9002]);
		yield* prune;
		assert.deepEqual(yield* kept, [1, 9000, 9001, 9002]);
		// A later pass resumes at the recent record and removes it once it is old enough.
		yield* sql`DELETE FROM events WHERE seq=9001`;
		yield* insert(9001, "http.request", 15 * day);
		yield* prune;
		assert.deepEqual(yield* kept, [1, 9000, 9002]);
	}).pipe(Effect.provide(layer));
}).pipe(Effect.scoped, Effect.provide(BunServices.layer));
main.pipe(Effect.andThen(Console.log("passed")), BunRuntime.runMain);
