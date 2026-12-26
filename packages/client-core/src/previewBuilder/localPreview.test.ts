import { describe, expect, it } from "vitest";
import { buildLocalPreviewDocument } from "./localPreview";

describe("buildLocalPreviewDocument", () => {
  it("inlines local CSS and classic JS into index.html with error overlay", () => {
    const res = buildLocalPreviewDocument({
      "index.html": `<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><h1>Hi</h1><script src="./app.js"></script></body></html>`,
      "styles.css": "h1 { color: red; }",
      "app.js": "console.log('ok');",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.html).toContain("<style data-pc-src=\"styles.css\">");
    expect(res.html).toContain("h1 { color: red; }");
    expect(res.html).toContain("console.log('ok');");
    expect(res.html).toContain("__pc_err");
    expect(res.warnings).toHaveLength(0);
  });

  it("rewrites multi-file ES module imports into importmap data URLs", () => {
    const res = buildLocalPreviewDocument({
      "index.html": `<!doctype html><html><head></head><body><script type="module" src="./src/main.js"></script></body></html>`,
      "src/main.js": `import { msg } from "./helper.js"; console.log(msg);`,
      "src/helper.js": `export const msg = "hello";`,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.html).toContain('<script type="importmap">');
    expect(res.html).toContain("pc://mod/src/helper.js");
    expect(res.html).toContain("data:text/javascript;charset=utf-8,");
    expect(res.warnings).toHaveLength(0);
  });

  it("returns error when index.html and fallback entries are missing", () => {
    const res = buildLocalPreviewDocument({ "README.md": "# hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("index.html");
  });

  it("blocks path traversal references and records warnings", () => {
    const res = buildLocalPreviewDocument({
      "index.html": `<!doctype html><html><head></head><body><script src="../outside.js"></script></body></html>`,
      "outside.js": "alert(1)",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.html).not.toContain("alert(1)");
    expect(res.html).toContain("blocked script");
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});
