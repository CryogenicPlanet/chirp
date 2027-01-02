import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("keeps PostgreSQL generic plans on GIN and covering indexes while preserving published visibility", async () => {
	const result = await promisify(execFile)("bun", [join(import.meta.dirname, "../../fixtures/pg-query-plans.ts")], {
		timeout: 60000,
	});
	expect(result.stdout).toContain("PG_QUERY_PLANS_VERIFIED");
}, 65000);
