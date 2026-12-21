// The JSON schemas Grok answers in, and the checks every answer passes before the app uses it. Structured
// output makes Grok follow the schema, but the answer is still model output: the checks reject anything
// malformed and clamp numbers to the ranges the app supports, rather than trusting it.

export type KeyPose = { at: number; pose: string };
export type ShotPlan = {
  name: string;
  prompt: string;
  view: "front" | "three-quarter" | "side";
  seconds: number;
  loop: boolean;
  key_poses: KeyPose[];
};

export const PARTS = ["head", "torso", "left_arm", "right_arm", "left_leg", "right_leg"] as const;
export const PROBLEM_KINDS = ["swapped_limbs", "wrong_facing", "wrong_pose", "jitter", "sliding_feet", "floor", "cropped", "other"] as const;
export type Part = (typeof PARTS)[number];
export type Problem = { kind: (typeof PROBLEM_KINDS)[number]; part: Part | "whole_body"; moments: number[]; detail: string };
export type Verdict = {
  parts: { part: Part; score: number; note: string }[];
  problems: Problem[];
  score: number;
  summary: string;
  retry_prompt: string;
};

export const PLAN_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "The move as a short clip title" },
    prompt: { type: "string", description: "The full prompt for the video model" },
    view: { type: "string", enum: ["front", "three-quarter", "side"] },
    seconds: { type: "integer", description: "Video length in seconds, 5 to 8" },
    loop: { type: "boolean" },
    key_poses: {
      type: "array",
      items: {
        type: "object",
        properties: { at: { type: "number" }, pose: { type: "string" } },
        required: ["at", "pose"],
        additionalProperties: false,
      },
    },
    declined: { type: "string", description: "Why this move won't be planned, or empty" },
    not_a_person: { type: "string", description: "What the subject is when it isn't one person moving their own body, or empty" },
  },
  required: ["name", "prompt", "view", "seconds", "loop", "key_poses", "declined", "not_a_person"],
  additionalProperties: false,
};

export const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    parts: {
      type: "array",
      items: {
        type: "object",
        properties: { part: { type: "string", enum: PARTS }, score: { type: "integer" }, note: { type: "string" } },
        required: ["part", "score", "note"],
        additionalProperties: false,
      },
    },
    problems: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: PROBLEM_KINDS },
          part: { type: "string", enum: [...PARTS, "whole_body"] },
          moments: { type: "array", items: { type: "integer" }, description: "The numbers of the moments where it shows" },
          detail: { type: "string" },
        },
        required: ["kind", "part", "moments", "detail"],
        additionalProperties: false,
      },
    },
    score: { type: "integer", description: "Overall, 0 to 100" },
    summary: { type: "string", description: "One or two sentences" },
    retry_prompt: { type: "string" },
  },
  required: ["parts", "problems", "score", "summary", "retry_prompt"],
  additionalProperties: false,
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string") throw new Error(`${field} isn't text`);
  return v.trim().slice(0, max);
};
const number = (v: unknown, field: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${field} isn't a number`);
  return v;
};
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export function checkPlan(value: unknown): ShotPlan {
  if (!isObject(value)) throw new Error("the plan isn't an object");
  const prompt = text(value.prompt, "prompt", 2000);
  if (prompt.length < 20) throw new Error("the video prompt is too short");
  const view = value.view;
  if (view !== "front" && view !== "three-quarter" && view !== "side") throw new Error("view isn't front, three-quarter, or side");
  if (typeof value.loop !== "boolean") throw new Error("loop isn't true or false");
  if (!Array.isArray(value.key_poses)) throw new Error("key_poses isn't a list");
  const seconds = clamp(Math.round(number(value.seconds, "seconds")), 5, 8);
  return {
    name: text(value.name, "name", 48) || "Move",
    prompt,
    view,
    seconds,
    loop: value.loop,
    key_poses: value.key_poses.slice(0, 6).map((pose, i) => {
      if (!isObject(pose)) throw new Error(`key pose ${i + 1} isn't an object`);
      return { at: clamp(number(pose.at, "key pose time"), 0, seconds), pose: text(pose.pose, "key pose", 200) };
    }),
  };
}

export function checkVerdict(value: unknown): Verdict {
  if (!isObject(value)) throw new Error("the verdict isn't an object");
  if (!Array.isArray(value.parts) || !Array.isArray(value.problems)) throw new Error("parts or problems isn't a list");
  const parts = PARTS.map((part) => {
    const found = (value.parts as unknown[]).find((p) => isObject(p) && p.part === part) as Record<string, unknown> | undefined;
    if (!found) throw new Error(`no score for ${part}`);
    return { part, score: clamp(Math.round(number(found.score, `${part} score`)), 0, 10), note: text(found.note, `${part} note`, 300) };
  });
  const problems = value.problems.slice(0, 20).map((p, i): Problem => {
    if (!isObject(p)) throw new Error(`problem ${i + 1} isn't an object`);
    const kind = PROBLEM_KINDS.find((k) => k === p.kind);
    const part = [...PARTS, "whole_body" as const].find((k) => k === p.part);
    if (!kind || !part) throw new Error(`problem ${i + 1} has an unknown kind or part`);
    const moments = Array.isArray(p.moments) ? p.moments.filter((m): m is number => Number.isInteger(m) && m >= 1 && m <= 50).slice(0, 20) : [];
    return { kind, part, moments, detail: text(p.detail, "problem detail", 400) };
  });
  return {
    parts,
    problems,
    score: clamp(Math.round(number(value.score, "score")), 0, 100),
    summary: text(value.summary, "summary", 600),
    retry_prompt: text(value.retry_prompt, "retry prompt", 2000),
  };
}

// Wraps a check function as a Standard Schema, which is what the SDK's toJson() takes to validate output.
export function standard<T>(check: (value: unknown) => T) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "prompt-to-3d-animation",
      validate(value: unknown): { value: T } | { issues: { message: string }[] } {
        try {
          return { value: check(value) };
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
        }
      },
    },
  };
}
