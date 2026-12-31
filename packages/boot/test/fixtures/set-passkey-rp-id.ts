import { Database } from "bun:sqlite";

// Wait for a concurrent writer instead of failing with SQLITE_BUSY when the
// server is committing another transaction on the same database.
const BUSY_TIMEOUT_MS = 10_000;

export function setPasskeyRpId(filename: string, rpId: string): void {
	const db = new Database(filename);
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		if (process.env.PASSKEY_READY_SIGNAL === "1") process.stdout.write("ready\n");
		db.run("UPDATE passkeys SET rp_id = ?", [rpId]);
	} finally {
		db.close();
	}
}

if (import.meta.main) {
	const [, , filename, rpId] = process.argv;
	if (!filename || !rpId) {
		throw new Error("usage: set-passkey-rp-id.ts <database> <rpId>");
	}
	setPasskeyRpId(filename, rpId);
}
