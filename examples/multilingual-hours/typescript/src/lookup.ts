import { readFile } from "node:fs/promises";
import type { Grok } from "@grok/sdk";

const branches = new Map([
  ["Harbor", { name: "Bibliothèque du Port", file: "harbor.tsv", locale: "fr" }],
  ["Garden", { name: "庭園図書館", file: "garden.tsv", locale: "ja" }],
]);
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const fields = ["opens", "closes"];

const choice = (values: string[]) => ({ type: "string", enum: [...values, "unknown"] });
const schema = {
  type: "object",
  properties: {
    branch: choice([...branches.keys()]),
    day: choice(weekdays),
    field: choice(fields),
  },
  required: ["branch", "day", "field"],
  additionalProperties: false,
};

// Only the branch names and the question go to Grok. Times and citations come from the local files.
export async function ask(client: Grok, question: string) {
  const names = [...branches].map(([id, branch]) => [id, branch.name]);
  const response = await client.responses.create({
    model: "grok-4.7",
    reasoning: { effort: "low" },
    input: [
      {
        role: "system",
        content: `Map a library hours question in any language to one branch, weekday and opening or closing time.
Use these branch IDs and local names, accepting translations of a branch name.
${JSON.stringify(names)}
Use unknown for missing, ambiguous or unsupported choices. Use unknown for dates, holidays, relative days
and requests involving multiple branches, days or times. Never infer a default branch or day.`,
      },
      { role: "user", content: question },
    ],
    text: { format: { type: "json_schema", name: "hours_lookup", schema } },
    stream: false,
  });
  return lookup(response.toJson());
}

// The same weekday has a different label in each source. January 1, 2024 was a Monday.
function dayLabel(day: number, locale: string) {
  const format = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  return format.format(Date.UTC(2024, 0, 1 + day));
}

export async function lookup(selection: unknown) {
  if (!selection || typeof selection !== "object") return null;
  const { branch, day, field } = selection as Record<string, unknown>;
  if (typeof branch !== "string") return null;
  const source = branches.get(branch);
  if (!source) return null;
  if (typeof day !== "string" || !weekdays.includes(day)) return null;
  if (typeof field !== "string" || !fields.includes(field)) return null;

  const text = await readFile(new URL(`../data/${source.file}`, import.meta.url), "utf8");
  const label = dayLabel(weekdays.indexOf(day), source.locale);
  const rows = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 }));
  const matches = rows.filter(({ line }) => line.startsWith(label + "\t"));
  if (matches.length !== 1) return null;

  const { line, number } = matches[0];
  const value = line.split("\t")[1 + fields.indexOf(field)];
  if (!value) return null;
  return { branch, day, field, value, citation: `${source.file}:${number}`, line };
}
