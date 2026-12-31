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
	});
	await Bun.sleep(200);
	writer.exec("COMMIT");
	const code = await child.exited;
	if (code !== 0) {
		console.error(await new Response(child.stderr).text());
		writer.close();
		process.exit(1);
	}
	writer.close();
	const reader = new Database(filename);
	const row = reader.query("SELECT rp_id FROM passkeys").get() as { rp_id: string } | null;
	reader.close();
	if (row?.rp_id !== "elsewhere.test") {
		console.error(`unexpected row: ${JSON.stringify(row)}`);
		process.exit(1);
	}
	console.log("ok");
} finally {
	await rm(directory, { recursive: true, force: true });
}
