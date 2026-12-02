import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  answerProblems,
  blockLabel,
  checkSurvey,
  cleanAnswers,
  evaluate,
  parseOption,
  parseSettings,
  surveyFromJson,
  surveyToJson,
  visibleQuestions,
} from "../src/survey/logic";
import { courseDemand, latestPerPerson, notResponded, readPeopleList, responseBundle, responsesTable } from "../src/survey/responses";
import { answerSummary } from "../src/survey/summary";
import type { Answers, ResponseFile, Survey } from "../src/survey/types";
import { surveyFromXlsxBytes, surveyToXlsxBytes } from "../src/survey/xlsx";

const load = (id: string): Survey => surveyFromJson(JSON.parse(readFileSync(`public/surveys/${id}.json`, "utf8")));
const EXAMPLES = (JSON.parse(readFileSync("public/surveys/index.json", "utf8")) as { id: string }[]).map((x) => x.id);

describe("published surveys", () => {
  it.each(EXAMPLES)("%s has no problems", (id) => {
    expect(checkSurvey(load(id)).filter((i) => i.level === "error")).toEqual([]);
  });
  it.each(EXAMPLES)("%s survives an Excel round trip unchanged", (id) => {
    const s = load(id);
    expect(surveyToJson(surveyFromXlsxBytes(surveyToXlsxBytes(s)))).toBe(surveyToJson(s));
  });
  it.each(EXAMPLES)("%s file is in the canonical JSON layout", (id) => {
    expect(readFileSync(`public/surveys/${id}.json`, "utf8")).toBe(surveyToJson(load(id)));
  });
});

describe("options and settings", () => {
  it("reads [explain]", () => {
    expect(parseOption("Unsure [explain: Tell us more]")).toEqual({ label: "Unsure", explain: "Tell us more" });
    expect(parseOption("Other [explain]")).toEqual({ label: "Other", explain: "Please explain" });
    expect(parseOption("Yes")).toEqual({ label: "Yes" });
  });
  it("reads settings", () => {
    expect(parseSettings("min=0; max = 9;slider")).toEqual({ min: "0", max: "9", slider: "yes" });
  });
  it("labels time blocks", () => {
    expect(blockLabel("08:00-09:15")).toBe("8:00–9:15 am");
    expect(blockLabel("11:00-12:15")).toBe("11:00 am–12:15 pm");
    expect(blockLabel("18:30-19:45")).toBe("6:30–7:45 pm");
  });
});

describe("conditions", () => {
  it("= and != (!= needs an answer)", () => {
    expect(evaluate("a = Yes", { a: "yes" })).toBe(true);
    expect(evaluate("a = Yes", {})).toBe(false);
    expect(evaluate("a != No", {})).toBe(false);
    expect(evaluate("a != No", { a: { value: "Unsure", explain: "" } })).toBe(true);
    expect(evaluate("a != No", { a: { value: "No" } })).toBe(false);
  });
  it("and / or, checkboxes", () => {
    const ans = { a: "Yes", b: [{ value: "x" }, { value: "y" }] };
    expect(evaluate("a = Yes and b = y", ans)).toBe(true);
    expect(evaluate("a = No or b = x", ans)).toBe(true);
    expect(evaluate("a = No or b = z", ans)).toBe(false);
  });
  it("reports bad conditions in checkSurvey", () => {
    const s = load("adjunct-student-2027-spring");
    s.questions[3] = { ...s.questions[3], show_if: "nope = Yes" };
    s.questions[4] = { ...s.questions[4], show_if: "teach_winter = Maybe" };
    const msgs = checkSurvey(s).map((i) => i.message);
    expect(msgs.some((m) => m.includes('"nope"'))).toBe(true);
    expect(msgs.some((m) => m.includes('"Maybe"'))).toBe(true);
  });
});

describe("answering the adjunct survey", () => {
  const s = load("adjunct-student-2027-spring");
  it("shows follow-ups only when they apply", () => {
    const ids = (a: Answers) => visibleQuestions(s, a).map((q) => q.id);
    expect(ids({})).not.toContain("winter_credits");
    expect(ids({ teach_winter: "Yes" })).toContain("winter_credits");
    expect(ids({})).not.toContain("online_experience");
    expect(ids({ modality: { value: "All online" } })).toContain("online_experience");
  });
  it("requires visible required questions and explanations", () => {
    const p = answerProblems(s, { student_line: { value: "Unsure", explain: "" } });
    expect(p.name).toBeDefined();
    expect(p.student_line).toMatch(/few words/);
    expect(p.winter_credits).toBeUndefined();
  });
  it("drops answers to hidden questions", () => {
    const a = cleanAnswers(s, { teach_winter: "No", winter_credits: 3, name: "A" });
    expect(a).toEqual({ teach_winter: "No", name: "A" });
  });
  it("makes a spreadsheet row and a summary", () => {
    const r: ResponseFile = {
      format: "tps-response",
      survey_id: s.id,
      survey_version: 1,
      submitted_at: "2026-11-20T14:03:00Z",
      answers: {
        name: "Alex Rivera",
        courses: [{ code: "PSYC 1000", note: "jumbo" }, { code: "PSYC 3400" }],
        availability: { available: ["M 08:00-09:15", "M 09:30-10:45", "M 11:00-12:15"], preferred: ["W 18:30-19:45"] },
      },
    };
    const [head, row] = responsesTable(s, [r]);
    expect(row[head.indexOf("courses 1")]).toBe("PSYC 1000");
    expect(row[head.indexOf("courses 1 note")]).toBe("jumbo");
    expect(row[head.indexOf("availability W 18:30-19:45")]).toBe("preferred");
    const avail = s.questions.find((q) => q.id === "availability")!;
    expect(answerSummary(s, avail, r.answers.availability)).toEqual(["Monday: 8:00 am–12:15 pm", "Wednesday: 6:30–7:45 pm (preferred)"]);
  });
});

describe("the Summer and Fall 2027 survey", () => {
  const s = load("teaching-2027-summer-fall");
  const ids = (a: Answers) => visibleQuestions(s, a).map((q) => q.id);
  it("follows the role", () => {
    const fac = ids({ role: { value: "Faculty" }, teach_fall: "Yes" });
    expect(fac).toEqual(expect.arrayContaining(["workload_target", "modality", "courses", "bell_codes"]));
    expect(fac).not.toContain("fall_hours");
    const adj = ids({ role: { value: "Adjunct instructor" }, teach_fall_adjunct: "Yes", other_bc: "Yes" });
    expect(adj).toEqual(expect.arrayContaining(["fall_hours", "other_bc_hours", "other_cuny", "modality_nonfaculty", "courses", "bell_codes"]));
    expect(adj).not.toContain("workload_target");
    expect(adj).not.toContain("program_year");
    const doc = { role: { value: "Doctoral student" } };
    expect(ids(doc)).toEqual(expect.arrayContaining(["program_year", "funding", "teach_fall_obligation", "also_adjunct", "doc_other_bc"]));
    expect(ids(doc)).not.toContain("fall_hours");
  });
  it("gives doctoral students lab assignments, and adjunct questions when they want them", () => {
    const labs = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "Yes" }, lab_assignment: { value: "No preference" } });
    expect(labs).toEqual(expect.arrayContaining(["lab_assignment", "lab_schedule_note", "bell_codes"]));
    expect(labs).not.toContain("doctoral_courses");
    expect(labs).not.toContain("courses");
    const regular = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "Yes" }, lab_assignment: { value: "I would like to be considered for a regular course" } });
    expect(regular).toContain("doctoral_courses");
    const adjOnly = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "No" }, also_adjunct: "Yes" });
    expect(adjOnly).toEqual(expect.arrayContaining(["advisor_permission", "adjunct_hours", "adjunct_courses", "adjunct_modality", "adjunct_bell_codes"]));
    expect(adjOnly).not.toContain("bell_codes");
    const adjOnlyOnline = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "No" }, also_adjunct: "Yes", adjunct_modality: [{ value: "In person" }, { value: "Online asynchronous" }] });
    expect(adjOnlyOnline).toEqual(expect.arrayContaining(["adjunct_exam_info", "adjunct_exam_slots"]));
    const adjOnlySync = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "No" }, also_adjunct: "Yes", adjunct_modality: [{ value: "Online synchronous" }] });
    expect(adjOnlySync).toContain("adjunct_exam_info");
    expect(adjOnlySync).not.toContain("adjunct_exam_slots");
    const unsure = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "I don't know" }, also_adjunct: "Yes" });
    expect(unsure).toEqual(expect.arrayContaining(["modality_nonfaculty", "lab_assignment", "lab_schedule_note", "bell_codes", "advisor_permission"]));
    expect(unsure).not.toContain("adjunct_modality");
    const both = ids({ role: { value: "Doctoral student" }, teach_fall_obligation: { value: "Yes" }, also_adjunct: "Yes" });
    expect(both).toContain("adjunct_courses");
    expect(both).not.toContain("adjunct_bell_codes");
  });
  it("lets people tick several modalities and follows the online ones", () => {
    const fac = { role: { value: "Faculty" }, teach_fall: "Yes" };
    expect(ids({ ...fac, modality: [{ value: "In person" }] })).not.toContain("exam_info");
    const async = ids({ ...fac, modality: [{ value: "In person" }, { value: "Online asynchronous" }] });
    expect(async).toEqual(expect.arrayContaining(["exam_info", "exam_slots"]));
    expect(async).not.toContain("online_experience");
    const adj = { role: { value: "Adjunct instructor" }, teach_fall_adjunct: "Yes" };
    expect(ids({ ...adj, modality_nonfaculty: [{ value: "In person" }] })).not.toContain("online_experience");
    const other = ids({ ...adj, modality_nonfaculty: [{ value: "Other", explain: "Hybrid" }] });
    expect(other).toContain("online_experience");
    expect(other).not.toContain("exam_info");
    const q = s.questions.find((x) => x.id === "summer1_modality")!;
    expect(q.type).toBe("checkboxes");
    expect(answerProblems(s, { teach_summer: "Yes", summer_sessions: [{ value: "Summer Session 1" }], summer1_modality: [] }).summer1_modality).toBeDefined();
    expect(answerSummary(s, q, [{ value: "Online synchronous" }, { value: "Other", explain: "Hybrid" }])).toEqual(["Online synchronous", "Other: Hybrid"]);
  });
  it("still reads modality answers given while the questions were single choice", () => {
    const old: ResponseFile = {
      format: "tps-response",
      survey_id: s.id,
      survey_version: 1,
      submitted_at: "2026-12-01T20:22:23.210Z",
      answers: { name: "A", email: "a@example.edu", modality_nonfaculty: { value: "All in-person" }, summer1_modality: { value: "In person" } },
    };
    const q = s.questions.find((x) => x.id === "modality_nonfaculty")!;
    expect(answerSummary(s, q, old.answers.modality_nonfaculty)).toEqual(["All in-person"]);
    const t = responsesTable(s, [old]);
    const col = (h: string) => t[1][(t[0] as string[]).indexOf(h)];
    expect(col("modality_nonfaculty: earlier answer")).toBe("All in-person");
    expect(col("summer1_modality: In person")).toBe("yes");
    expect(responseBundle(s, [old]).responses[0].answers.summer1_modality).toEqual([{ value: "In person" }]);
  });
  it("asks about each summer session ticked", () => {
    const a = ids({ teach_summer: "Yes", summer_sessions: [{ value: "Summer Session 2" }] });
    expect(a).toContain("summer2_courses");
    expect(a).not.toContain("summer1_courses");
  });
  it("accepts several emails separated by semicolons", () => {
    expect(answerProblems(s, { email: "a@brooklyn.cuny.edu; b@gmail.com" }).email).toBeUndefined();
    expect(answerProblems(s, { email: "a@brooklyn.cuny.edu; nope" }).email).toMatch(/"nope"/);
  });
  it("keeps bell codes in a spreadsheet row and a summary", () => {
    const bell = s.questions.find((q) => q.id === "bell_codes")!;
    const v = { available: ["MW9"], preferred: ["TR11", "EMW6"] };
    const r: ResponseFile = { format: "tps-response", survey_id: s.id, survey_version: 1, submitted_at: "2026-12-01T00:00:00Z", answers: { role: { value: "Faculty" }, teach_fall: "Yes", bell_codes: v } };
    const [head, row] = responsesTable(s, [r]);
    expect(row[head.indexOf("bell_codes MW9")]).toBe("available");
    expect(row[head.indexOf("bell_codes TR11")]).toBe("preferred");
    expect(row[head.indexOf("bell_codes MW8")]).toBe("");
    expect(answerSummary(s, bell, v)).toEqual([
      "Preferred: TR11 (Tue & Thu, 11:00 am–12:15 pm), EMW6 (Mon & Wed, 6:30–7:45 pm)",
      "Available: MW9 (Mon & Wed, 9:30–10:45 am)",
    ]);
    const fac = { role: { value: "Faculty" }, teach_fall: "Yes" };
    expect(cleanAnswers(s, { ...fac, bell_codes: { available: [], preferred: [] } })).toEqual(fac);
  });
});

describe("looking at responses", () => {
  const s = load("faculty-2027-spring");
  const resp = (person_id: string, at: string, courses: string[], name = person_id): ResponseFile => ({
    format: "tps-response",
    survey_id: s.id,
    survey_version: 1,
    person_id,
    token: "secret-token-1234567",
    submitted_at: at,
    answers: { name, courses: courses.map((code) => ({ code })) },
  });
  const files = [
    resp("p1", "2026-11-01T10:00:00Z", ["PSYC 1000"], "Ann"),
    resp("p1", "2026-11-02T10:00:00Z", ["PSYC 2001", "PSYC 1000"], "Ann"),
    resp("p2", "2026-11-01T12:00:00Z", ["PSYC 1000"], "Bo"),
  ];

  it("keeps the latest submission per person", () => {
    const latest = latestPerPerson(files);
    expect(latest.map((r) => [r.person_id, r.submitted_at])).toEqual([
      ["p1", "2026-11-02T10:00:00Z"],
      ["p2", "2026-11-01T12:00:00Z"],
    ]);
  });

  it("counts course demand by rank", () => {
    const d = courseDemand(s, latestPerPerson(files), "courses");
    expect(d[0]).toMatchObject({ code: "PSYC 1000", count: 2, byRank: [1, 1], people: ["Bo", "Ann"] });
    expect(d[1]).toMatchObject({ code: "PSYC 2001", count: 1, byRank: [1] });
  });

  it("bundles the survey with one response per person and no tokens", () => {
    const b = responseBundle(s, files, new Date("2026-11-09T00:00:00Z"));
    expect(b).toMatchObject({ format: "tps-response-bundle", bundle_version: 1, exported_at: "2026-11-09T00:00:00.000Z" });
    expect(b.survey.id).toBe(s.id);
    expect(b.responses).toHaveLength(2);
    expect(b.responses.some((r) => "token" in r)).toBe(false);
  });

  it("finds people who have not responded", () => {
    const csv = new TextEncoder().encode("id,name,email,link\np1,Ann,a@x.edu,https://x\np3,Cy,c@x.edu,https://x\n");
    const people = readPeopleList(csv);
    expect(notResponded(people, latestPerPerson(files)).map((p) => p.id)).toEqual(["p3"]);
  });
});

describe("surveys open to anyone", () => {
  const s = load("teaching-2027-summer-fall");
  const resp = (email: string, at: string, id: string): ResponseFile => ({
    format: "tps-response",
    survey_id: s.id,
    survey_version: 1,
    response_id: id,
    submitted_at: at,
    answers: { name: "Alex Rivera", email },
  });

  it("keeps the access setting through JSON and Excel", () => {
    expect(s.access).toBe("anyone");
    expect(surveyFromJson(JSON.parse(surveyToJson(s))).access).toBe("anyone");
    expect(surveyFromXlsxBytes(surveyToXlsxBytes(s)).access).toBe("anyone");
    const personal = load("adjunct-student-2027-spring");
    expect(personal.access).toBeUndefined();
    expect(surveyToJson(personal)).not.toContain('"access"');
  });
  it("keeps the latest submission per email, ignoring case", () => {
    const files = [resp("A@example.edu", "2027-03-01T10:00:00Z", "AAAAAA"), resp("a@example.edu; alt@gmail.com", "2027-03-02T10:00:00Z", "BBBBBB")];
    const latest = latestPerPerson(files);
    expect(latest.map((r) => r.response_id)).toEqual(["BBBBBB"]);
    expect(responsesTable(s, latest)[0]).toContain("response_id");
  });
  it("matches the people list by any email when there are no ids", () => {
    const csv = new TextEncoder().encode("id,name,email\np1,Alex Rivera,alt@gmail.com\n,Sam Lee,sam@example.edu\np3,Kim Park,kim@example.edu\n");
    const people = readPeopleList(csv);
    expect(people).toHaveLength(3);
    const files = [resp("a@example.edu; ALT@gmail.com", "2027-03-02T10:00:00Z", "BBBBBB"), resp("sam@example.edu", "2027-03-02T11:00:00Z", "CCCCCC")];
    expect(notResponded(people, files).map((p) => p.name)).toEqual(["Kim Park"]);
  });
});
