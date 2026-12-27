import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const directory = process.env.COMMS_INITIALIZE_NATIVE_CONFIG_DIR;

for (const engine of ["sqlite", "pg", "mysql"])
	it.skipIf(engine !== "sqlite" && !directory)(
		`${engine} deletes only published request records older than 14 days`,
		async () => {
			const { stdout } = await execute("bun", [
				`${import.meta.dirname}/fixtures/request-retention-native.ts`,
				engine,
				...(directory ? [directory] : []),
			]);
			expect(stdout.trim()).toBe("passed");
		},
		30_000,
	);
