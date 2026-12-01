import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { fileStamp, type Env } from "../worker/src/index";

const SURVEY = JSON.parse(readFileSync("public/surveys/adjunct-student-2027-spring.json", "utf8"));
const OPEN = JSON.parse(readFileSync("public/surveys/teaching-2027-summer-fall.json", "utf8"));
const TOKEN = "abcdefghijklmnopqrstuvwx";
const env: Env = {
  GITHUB_TOKEN: "test",
  RESPONSES_REPO: "org/private",
  ALLOWED_ORIGINS: "https://org.github.io,http://localhost:5191",
  SURVEYS_BASE: "https://org.github.io/site/surveys/",
};
const b64 = (s: string) => Buffer.from(s).toString("base64");

let files: Record<string, { sha: string; text: string }>;
let puts: { path: string; body: { sha?: string; content: string } }[];

beforeEach(() => {
  files = { "tokens.json": { sha: "t1", text: JSON.stringify({ [TOKEN]: "p-023" }) } };
  puts = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(env.SURVEYS_BASE)) {
      if (url.endsWith("adjunct-student-2027-spring.json")) return Response.json({ ...SURVEY, closes: undefined });
      if (url.endsWith("teaching-2027-summer-fall.json")) return Response.json(OPEN);
      return new Response("", { status: 404 });
    }
    const m = url.match(/\/repos\/org\/private\/contents\/([^?]+)/);
    if (!m) throw new Error(`unexpected fetch ${url}`);
    const path = m[1];
    if ((init?.method ?? "GET") === "GET") {
      const f = files[path];
      return f ? Response.json({ sha: f.sha, content: b64(f.text) }) : new Response("", { status: 404 });
    }
    const body = JSON.parse(String(init!.body));
    // Like GitHub: writing over an existing file without its sha is refused.
    if (files[path] && body.sha !== files[path].sha) return Response.json({ message: "sha wasn't supplied" }, { status: 422 });
    puts.push({ path, body });
    files[path] = { sha: `s${puts.length}`, text: Buffer.from(body.content, "base64").toString() };
    return Response.json({}, { status: 201 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const answers = {
  name: "Alex Rivera",
  email: "a@example.edu",
  teach_winter: "No",
  teach_spring: "Yes",
  spring_credits: 6,
  winter_credits: 3, // hidden (teach_winter = No): must be dropped
  student_line: { value: "No" },
  modality: { value: "All in-person" },
  courses: [{ code: "PSYC 1000" }],
  availability: { available: ["M 08:00-09:15"], preferred: [] },
};
const submit = (body: unknown, origin = "https://org.github.io") =>
  worker.fetch(new Request("https://w.example/submit", { method: "POST", headers: { Origin: origin }, body: JSON.stringify(body) }), env);

describe("worker /submit", () => {
  it("saves a response under the person's id, dropping hidden answers", async () => {
    const res = await submit({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://org.github.io");
    expect(puts).toHaveLength(1);
    expect(puts[0].path).toBe("responses/adjunct-student-2027-spring/p-023.json");
    const saved = JSON.parse(files[puts[0].path].text);
    expect(saved.person_id).toBe("p-023");
    expect(saved.answers.winter_credits).toBeUndefined();
    expect(saved.answers.spring_credits).toBe(6);
  });
  it("overwrites on resubmit, passing the old sha", async () => {
    await submit({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers });
    await submit({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers: { ...answers, spring_credits: 3 } });
    expect(puts[1].body.sha).toBe("s1");
    expect(JSON.parse(files[puts[1].path].text).answers.spring_credits).toBe(3);
  });
  it("rejects unknown tokens, other origins, missing answers and unknown surveys", async () => {
    expect((await submit({ token: "x".repeat(24), surveyId: "adjunct-student-2027-spring", answers })).status).toBe(403);
    expect((await submit({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers }, "https://evil.example")).status).toBe(403);
    const r = await submit({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers: { name: "A" } });
    expect(r.status).toBe(422);
    expect((await r.json()).problems.email).toBeDefined();
    expect((await submit({ token: TOKEN, surveyId: "nope", answers })).status).toBe(404);
    expect(puts).toHaveLength(0);
  });
  it("refuses submissions over the rate limit", async () => {
    const limited = { ...env, SUBMIT_LIMITER: { limit: async () => ({ success: false }) } };
    const res = await worker.fetch(
      new Request("https://w.example/submit", { method: "POST", headers: { Origin: "https://org.github.io" }, body: JSON.stringify({ token: TOKEN, surveyId: "adjunct-student-2027-spring", answers }) }),
      limited,
    );
    expect(res.status).toBe(429);
    expect(puts).toHaveLength(0);
  });
  it("answers the CORS preflight", async () => {
    const res = await worker.fetch(new Request("https://w.example/submit", { method: "OPTIONS", headers: { Origin: "http://localhost:5191" } }), env);
    expect(res.status).toBe(204);
  });
});

describe("worker /submit, survey open to anyone", () => {
  const open = { name: "Alex Rivera", email: "a@example.edu; alex@gmail.com", role: { value: "Faculty" }, teach_fall: "No", teach_summer: "No" };
  const NAME_RE = /^responses\/teaching-2027-summer-fall\/\d{4}-\d\d-\d\dT\d{6}Z-[A-Z2-9]{6}\.json$/;

  it("needs no personal link and saves each submission as a new file", async () => {
    const r1 = await submit({ surveyId: "teaching-2027-summer-fall", answers: open });
    expect(r1.status).toBe(200);
    const reply = await r1.json();
    expect(reply.responseId).toMatch(/^[A-Z2-9]{6}$/);
    await submit({ surveyId: "teaching-2027-summer-fall", answers: { ...open, teach_fall: "Yes" } }); // second try: incomplete
    await submit({ surveyId: "teaching-2027-summer-fall", answers: open });
    expect(puts).toHaveLength(2);
    expect(puts[0].path).toMatch(NAME_RE);
    expect(puts[1].path).toMatch(NAME_RE);
    expect(puts[0].path).not.toBe(puts[1].path);
    expect(puts.every((p) => p.body.sha === undefined)).toBe(true);
    const saved = JSON.parse(files[puts[0].path].text);
    expect(saved.person_id).toBeUndefined();
    expect(saved.response_id).toBe(reply.responseId);
    expect(puts[0].path).toContain(`-${reply.responseId}.json`);
    expect(saved.submitted_at).toBe(reply.submittedAt);
  });
  it("never overwrites: a taken name gets a new code", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-04T15:22:10.123Z"));
    const spy = vi.spyOn(crypto, "getRandomValues");
    spy.mockImplementationOnce((a) => (a as Uint8Array).fill(0) as never).mockImplementationOnce((a) => (a as Uint8Array).fill(0) as never);
    try {
      await submit({ surveyId: "teaching-2027-summer-fall", answers: open });
      await submit({ surveyId: "teaching-2027-summer-fall", answers: { ...open, name: "Sam Lee" } });
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
    const paths = puts.map((p) => p.path);
    expect(paths[0]).toBe("responses/teaching-2027-summer-fall/2027-03-04T152210Z-AAAAAA.json");
    expect(paths).toHaveLength(2);
    expect(paths[1]).not.toBe(paths[0]);
    expect(JSON.parse(files[paths[0]].text).answers.name).toBe("Alex Rivera");
  });
  it("still checks origin and required answers", async () => {
    expect((await submit({ surveyId: "teaching-2027-summer-fall", answers: open }, "https://evil.example")).status).toBe(403);
    expect((await submit({ surveyId: "teaching-2027-summer-fall", answers: { name: "A" } })).status).toBe(422);
    expect(puts).toHaveLength(0);
  });
  it("names files by time without colons or fractions", () => {
    expect(fileStamp("2027-03-04T15:22:10.123Z")).toBe("2027-03-04T152210Z");
  });
});
