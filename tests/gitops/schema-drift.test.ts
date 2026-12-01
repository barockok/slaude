import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LAYOUT_SCHEMA_FILE, LAYOUT_SCHEMA_URL, buildLayoutJsonSchema, layoutSchemaText } from "../../scripts/gen-agent-schema";

describe("docs/site/schemas/layout.schema.json", () => {
  test("the committed file is what the Zod schema generates (run `bun run schema:agent`)", () => {
    expect(readFileSync(LAYOUT_SCHEMA_FILE, "utf8")).toBe(layoutSchemaText());
  });

  test("it is published under the docs site's schemas path", () => {
    expect(buildLayoutJsonSchema().$id).toBe(LAYOUT_SCHEMA_URL);
    expect(LAYOUT_SCHEMA_URL).toBe("https://barockok.github.io/slaude/schemas/layout.schema.json");
  });
});
