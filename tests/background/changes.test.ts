import { describe, expect, test } from "bun:test";
import { changeCounts, hasChanges, logFields, parseChanges, serializeChanges, type RunChanges } from "../../src/background/changes";

const upd: RunChanges = { skills: [{ name: "jira-triage", from: 3, to: 4 }, { name: "ngmis-query", from: null, to: 1 }] };

describe("run changes", () => {
  test("counts by kind", () => {
    expect(changeCounts({ ...upd, pages: 3, lessonsAdded: 2, lessonsChanged: 1, retired: ["old"] })).toEqual({
      skill_new: 1,
      skill_updated: 1,
      skill_retired: 1,
      page_saved: 3,
      lesson_added: 2,
      lesson_changed: 1,
    });
  });
  test("nothing changed is explicit", () => {
    expect(hasChanges({})).toBe(false);
    expect(hasChanges({ pages: 0, skills: [] })).toBe(false);
    expect(logFields({})).toBe("skills_new=0 skills_updated=0 pages=0 changed=none");
  });
  test("the log fields are stable key=value pairs", () => {
    expect(logFields({ skills: [{ name: "jira-triage", from: 3, to: 4 }] })).toBe("skills_new=0 skills_updated=1 skills=jira-triage(v3->v4) pages=0");
    expect(logFields(upd)).toBe("skills_new=1 skills_updated=1 skills=jira-triage(v3->v4),ngmis-query(new) pages=0");
  });
  test("lessons, retirements and coverage appear only when known", () => {
    expect(logFields({ pages: 14, lessonsAdded: 1, lessonsChanged: 0, retired: ["a"], reviewed: 1, cutShort: 1 })).toBe(
      "skills_new=0 skills_updated=0 pages=14 lessons_added=1 lessons_changed=0 skills_retired=1 reviewed=1 cut_short=1",
    );
  });
  test("a skill name cannot smuggle markup, spaces or newlines into a line", () => {
    expect(logFields({ skills: [{ name: "x <!channel> *bold*\nfoo", from: null, to: 1 }] })).toBe("skills_new=1 skills_updated=0 skills=x___channel___bold__foo(new) pages=0");
  });
  test("round trips through the ledger column, and bad text reads as none", () => {
    const c: RunChanges = { ...upd, pages: 2, pageSlugs: ["a/b"], reviewed: 1, cutShort: 0 };
    expect(parseChanges(serializeChanges(c))).toEqual(c);
    expect(parseChanges(null)).toBeNull();
    expect(parseChanges("{nope")).toBeNull();
    expect(parseChanges('{"skills":"x","pages":"y"}')).toEqual({});
  });
  test("slugs and skills are capped in the stored form", () => {
    const many = Array.from({ length: 80 }, (_, i) => `p/${i}`);
    const back = parseChanges(serializeChanges({ pages: 80, pageSlugs: many, skills: Array.from({ length: 60 }, (_, i) => ({ name: `s${i}`, from: null, to: 1 })) }))!;
    expect(back.pages).toBe(80);
    expect(back.pageSlugs!.length).toBeLessThanOrEqual(20);
    expect(back.skills!.length).toBeLessThanOrEqual(30);
  });
});
