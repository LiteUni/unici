import { describe, expect, it } from "vitest";
import {
  encodePathSegment,
  escapeHtml,
  html,
  joinHtml,
  rawHtml,
  safeHref,
} from "../../../src/server/ui/html.ts";

describe("html escaping helpers", () => {
  it("escapes special HTML characters in text and attribute contexts", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
  });

  it("escapes all interpolated values in html tagged templates except explicit SafeHtml", () => {
    const evilAttr = `"><img src=x onerror=alert(1)>`;
    const safe = rawHtml("<span>ok</span>");
    const rendered = html`<p a="${evilAttr}">${"<b>x</b>"}${safe}${null}${false}${42}</p>`;
    expect(rendered.value).toBe(
      `<p a="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">&lt;b&gt;x&lt;/b&gt;<span>ok</span>42</p>`,
    );
  });

  it("escapes array items and joinHtml separators unless marked safe", () => {
    const items = ["<a/>", rawHtml("<em>safe</em>")];
    const joined = joinHtml(items, " | <sep> ");
    expect(joined.value).toBe("&lt;a/&gt; | &lt;sep&gt; <em>safe</em>");
  });

  it("allows only http, https, and single-slash relative URLs in safeHref", () => {
    expect(safeHref("https://example.com/repo")).toBe("https://example.com/repo");
    expect(safeHref("http://localhost:8787/eval/1")).toBe("http://localhost:8787/eval/1");
    expect(safeHref("/project/acme%2Fwidgets")).toBe("/project/acme%2Fwidgets");
    expect(safeHref("  /styles.css  ")).toBe("/styles.css");

    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("JAVASCRIPT:alert(1)")).toBeNull();
    expect(safeHref("java\tscript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHref("vbscript:msgbox(1)")).toBeNull();
    expect(safeHref("//evil.example.com/phish")).toBeNull();
    expect(safeHref("\\evil.example.com")).toBeNull();
    expect(safeHref("")).toBeNull();
    expect(safeHref(null)).toBeNull();
  });

  it("encodes path segments safely", () => {
    expect(encodePathSegment("acme/widgets")).toBe("acme%2Fwidgets");
    expect(encodePathSegment("<script>")).toBe("%3Cscript%3E");
  });
});
