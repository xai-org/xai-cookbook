import assert from "node:assert/strict";
import test from "node:test";
import { buildCacheControl } from "../src/cache.ts";

test("buildCacheControl formats public and private cache headers", () => {
  assert.equal(
    buildCacheControl({ maxAgeSec: 300, staleWhileRevalidateSec: 60 }),
    "public, max-age=300, stale-while-revalidate=60",
  );
  assert.equal(
    buildCacheControl({ maxAgeSec: 60, isPrivate: true, immutable: true }),
    "private, max-age=60, immutable",
  );
});
