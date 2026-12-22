import { describe, expect, it } from "vitest";
import { elicitation, questionOf, withoutLinks } from "@/lib/elicitation";
import { inputText } from "@/lib/inputs";

const url = "https://mcp.linear.app/connect?state=s3cr3t&id=42";

describe("elicitation", () => {
  it("tells a form, a page to open and anything else apart", () => {
    const schema = { type: "object", properties: {} };
    expect(elicitation({ question: "Which order?" })).toBeUndefined();
    expect(elicitation({ elicitation: { mode: "form", requestedSchema: schema } })).toEqual({ mode: "form", schema });
    expect(elicitation({ elicitation: { requestedSchema: schema } })).toEqual({ mode: "form", schema });
    expect(elicitation({ elicitation: { mode: "url", url } })).toEqual({ mode: "url", url });
    for (const other of [null, "form", { mode: "form" }, { mode: "voice" }]) expect(elicitation({ elicitation: other })).toEqual({ mode: "other" });
  });
});

describe("withoutLinks", () => {
  it.each([
    [`Open ${url} to connect.`, "Open (link hidden) to connect."],
    [`[Connect](${url})`, "(link hidden)"],
    ["Go to mcp.linear.app/connect?state=s3cr3t&id=42", "Go to (link hidden)"],
    ["Use the path /connect?state=s3cr3t&id=42 there", "Use the path (link hidden) there"],
    ["Another page: www.example.com or http://10.0.0.1/a", "Another page: (link hidden) or (link hidden)"],
    ["Port linear.app:8443/x", "Port (link hidden)"],
    ["Connect your linear.app account, e.g. for issues and/or projects.", "Connect your linear.app account, e.g. for issues and/or projects."],
    ["Two lines\n\nstay two lines.", "Two lines\n\nstay two lines."],
  ])("%s", (text, clean) => expect(withoutLinks(text, url)).toBe(clean));

  it("says nothing when the address was broken up", () => {
    expect(withoutLinks("mcp.linear.app /connect ?state=s3cr3t &id=42", url)).toBe("");
  });
});

it("asks without the page's address wherever a request is one line of text", () => {
  const prompt = { tool: "linear__create_issue", question: `Sign in at ${url}`, elicitation: { mode: "url", message: "x", url } };
  expect(questionOf(prompt)).toBe("Sign in at (link hidden)");
  expect(inputText({ kind: "question", prompt })).toBe("Sign in at (link hidden)");
  expect(inputText({ kind: "question", prompt: { elicitation: { mode: "url", url } } })).toBe("Asked for a sign-in");
  // A form's own words may name a page: only a sign-in's page belongs to one person.
  expect(questionOf({ question: `See ${url}`, elicitation: { mode: "form", requestedSchema: {} } })).toBe(`See ${url}`);
});
