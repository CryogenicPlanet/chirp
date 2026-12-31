import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = await mkdtemp(join(tmpdir(), "comms-passkey-busy-check-"));
try {
	const filename = join(directory, "boot.db");
	const writer = new Database(filename);
	writer.exec("CREATE TABLE passkeys (rp_id TEXT); INSERT INTO passkeys VALUES ('comms.test')");
	writer.exec("BEGIN IMMEDIATE");
	writer.run("UPDATE passkeys SET rp_id='comms.test'");
	const child = Bun.spawn(["bun", join(import.meta.dirname, "set-passkey-rp-id.ts"), filename, "elsewhere.test"], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PASSKEY_READY_SIGNAL: "1" },
	});
	// Wait until the child has opened the database and is about to run its
	// UPDATE, then keep the lock held for a moment so a missing busy timeout
	// would fail. The child prints "ready" and enters SQLite synchronously in
	// the same turn, so it is waiting on our lock before we commit.
	const decoder = new TextDecoder();
	let childOutput = "";
	let childReady = false;
	const pump = (async () => {
		for await (const chunk of child.stdout) {
			childOutput += decoder.decode(chunk, { stream: true });
			if (childOutput.includes("ready")) childReady = true;
		}
	})();
	for (let waited = 0; !childReady && waited < 10_000; waited += 10) await Bun.sleep(10);
	if (!childReady) {
		console.error(`child did not signal ready: ${childOutput}`);
		writer.exec("ROLLBACK");
		writer.close();
		child.kill();
		await child.exited;
		process.exit(1);
	}
	await Bun.sleep(250);
	writer.exec("COMMIT");
	await pump;
	const code = await child.exited;
	if (code !== 0) {
		console.error(await new Response(child.stderr).text());
		writer.close();
		process.exit(1);
	}
	writer.close();
	const reader = new Database(filename);
	const row: unknown = reader.query<{ rp_id: string }, []>("SELECT rp_id FROM passkeys").get();
	reader.close();
	if (typeof row !== "object" || row === null || !("rp_id" in row) || row.rp_id !== "elsewhere.test") {
		console.error(`unexpected row: ${JSON.stringify(row)}`);
		process.exit(1);
	}
	console.log("ok");
} finally {
	await rm(directory, { recursive: true, force: true });
}
