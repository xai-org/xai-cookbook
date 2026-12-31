import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Grok } from "@grok/sdk";
import { ask, lookup } from "./lookup.ts";

test("a Spanish question sends no source rows and retrieves the exact French closing time", async () => {
  const question = "¿A qué hora cierra la biblioteca del puerto los sábados?";
  // Use the real SDK with an offline transport. The fixed response lets us test the request and lookup without a live key.
  const client = new Grok({
    apiKey: "offline",
    fetch: async (request) => {
      const body = JSON.parse(await new Request(request).text());
      assert.equal(body.input[1].content, question);
      assert.equal(body.text.format.type, "json_schema");
      assert.doesNotMatch(JSON.stringify(body), /17:30/);
      const text = JSON.stringify({ branch: "Harbor", day: "Saturday", field: "closes" });
      return Response.json({
        id: "sample",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      });
    },
  });
  const answer = await ask(client, question);
  assert.equal(answer?.value, "17:30");
  assert.equal(answer?.citation, "harbor.tsv:3");
  const source = await readFile(new URL("../data/harbor.tsv", import.meta.url), "utf8");
  assert.equal(answer?.line, source.split(/\r?\n/)[2]);
});

test("a different branch on the same day uses its own row and the requested column", async () => {
  const query = { branch: "Garden", day: "Saturday" };
  const opened = await lookup({ ...query, field: "opens" });
  const closed = await lookup({ ...query, field: "closes" });
  assert.equal(opened?.value, "09:00");
  assert.equal(closed?.value, "18:00");
  assert.equal(closed?.citation, "garden.tsv:3");
  assert.equal(closed?.line, "土曜日\t09:00\t18:00");
});

test("explicitly closed differs from missing hours or an ambiguous question", async () => {
  const query = { branch: "Harbor", day: "Sunday", field: "opens" };
  assert.equal((await lookup(query))?.value, "fermé");
  assert.equal(await lookup({ ...query, day: "Monday" }), null);
  assert.equal(await lookup({ ...query, branch: "unknown" }), null);
  assert.equal(await lookup({ ...query, field: "unknown" }), null);
  assert.equal(await lookup({ ...query, day: "unknown" }), null);
});
