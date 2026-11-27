import { describe, expect, it } from "vitest";
import { linkify } from "../src/web/ui/linkify.ts";

describe("linkify", () => {
  it("leaves plain text alone", () => {
    expect(linkify("no links here")).toEqual([{ text: "no links here" }]);
  });

  it("links http and https URLs between text", () => {
    expect(linkify("see https://example.com/a?b=1 and http://x.org")).toEqual([
      { text: "see " },
      { text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
      { text: " and " },
      { text: "http://x.org", href: "http://x.org" },
    ]);
  });

  it("keeps sentence punctuation out of the link", () => {
    expect(linkify("Look: https://example.com/page.")).toEqual([
      { text: "Look: " },
      { text: "https://example.com/page", href: "https://example.com/page" },
      { text: "." },
    ]);
    expect(linkify("(https://example.com)")).toEqual([
      { text: "(" },
      { text: "https://example.com", href: "https://example.com" },
      { text: ")" },
    ]);
  });

  it("keeps a closing bracket the link itself opened", () => {
    const url = "https://en.wikipedia.org/wiki/Foo_(bar)";
    expect(linkify(`${url}, nice`)).toEqual([{ text: url, href: url }, { text: ", nice" }]);
  });

  it("never links other schemes", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "file:///etc/passwd"]) {
      expect(linkify(text)).toEqual([{ text }]);
    }
    expect(linkify("xjavascript:https://ok.example")[1]).toEqual({ text: "https://ok.example", href: "https://ok.example" });
  });

  it("skips a scheme with no host", () => {
    expect(linkify("https://")).toEqual([{ text: "https://" }]);
  });
});
