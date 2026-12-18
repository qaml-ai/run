import "./use-old-console";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CredentialsPage } from "@/pages/credential-store";
import { DefinitionsPage } from "@/pages/definitions";
import { routeFor } from "@/lib/nav";
import { json } from "./agent-fixtures";

const credential = { id: "crd_a", key: "audit", envName: "AUDIT", allowedHosts: ["audit.example.com"] };
const path = "/console/v2/credentials";
const secret = crypto.randomUUID();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stub(read: (url: string) => unknown, write = () => json({})) {
  const mutations: { path: string; method?: string; body: Record<string, unknown>; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "GET") return json(read(url));
    const body = JSON.parse(String(init.body ?? "{}"));
    // Keep payloads out of test diagnostics.
    if ("value" in body) body.value = body.value === secret;
    if (body.auth?.token) body.auth.token = body.auth.token === secret;
    mutations.push({ path: url, method: init.method, body, headers: new Headers(init.headers) });
    return write();
  });
  return mutations;
}

const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function choose(label: string, name: string) {
  await userEvent.click(await screen.findByLabelText(label));
  await userEvent.click(await screen.findByRole("option", { name }));
}
async function action(name: string, verb: string) {
  await click(`Actions for ${name}`);
  fireEvent.click(await screen.findByRole("menuitem", { name: verb }));
  return within(await screen.findByRole("dialog"));
}

it.each([
  { status: 400, code: "invalid_request", message: /Could not complete/ },
  { status: 409, code: "credential_exists", message: /That name is taken.*rotate the existing credential/ },
])("clears secret input and shows a safe message for $code on create", async ({ status, code, message }) => {
  expect(routeFor("integrations/credentials").page).toBe("credentials");
  const writes = stub(() => ({ credentials: [] }), () => Response.json({ error: { code, message: secret } }, { status }));
  render(<CredentialsPage />);
  await click("Create credential");
  const dialog = within(await screen.findByRole("dialog"));
  fill("Name", credential.key);
  fill("Environment variable", credential.envName);
  fill("Allowed hosts", credential.allowedHosts[0]);
  fill("Secret value", secret);
  const input = dialog.getByLabelText<HTMLInputElement>("Secret value");
  expect(input.type).toBe("password");
  fireEvent.click(dialog.getByRole("button", { name: "Create credential" }));
  await dialog.findByText(message);
  expect(input.value.length).toBe(0);
  expect(document.body.textContent?.includes(secret)).toBe(false);
  expect(writes).toHaveLength(1);
  expect(writes[0].headers.get("If-None-Match")).toBe("*");
  expect(writes[0].headers.get("X-Agent-Runtime-Console")).toBe("1");
  expect(writes[0]).toMatchObject({ method: "PUT", path: path + "/audit", body: { value: true, envName: "AUDIT", allowedHosts: credential.allowedHosts } });
});

it("shows credential metadata, rotates only the value and confirms deletion", async () => {
  const writes = stub(url => url.includes("/audit?limit=10") ? { events: [{ id: "evt", action: "attach", at: 1, scope: "agent:bot" }] }
    : url === path + "/audit" ? { ...credential, inject: ["header"] } : { credentials: [credential] });
  render(<CredentialsPage />);
  await click("audit");
  await screen.findByText("Injection in header");
  await screen.findByText(/agent:bot/);
  await click("Close");
  const rotate = await action("audit", "Rotate");
  fill("Secret value", secret);
  fireEvent.click(rotate.getByRole("button", { name: "Rotate credential" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes[0].body).toEqual({ value: true });
  const remove = await action("audit", "Delete");
  expect(writes).toHaveLength(1);
  fireEvent.click(remove.getByRole("button", { name: "Delete credential" }));
  await waitFor(() => expect(writes[1]).toMatchObject({ path: path + "/audit", method: "DELETE" }));
});

it("creates a secretless AWS role, displays its trust conditions and edits hosts without rotating", async () => {
  const awsRoleArn = "arn:aws:iam::123456789012:role/Monitor";
  const awsOidc = { issuer: "https://run.camelai.com/v2/issuers/iss_a", audience: "sts.amazonaws.com", subject: "credential:crd_a" };
  const input = { awsRoleArn, envName: "AWS_ACCESS_KEY_ID", allowedHosts: ["cloudtrail.us-east-1.amazonaws.com"] };
  const row = { ...credential, ...input, awsOidc, inject: [] };
  let created = false;
  const writes = stub(url => url.includes("/audit?limit=10") ? { events: [] }
    : url === path + "/audit" ? row : { credentials: created ? [row] : [] }, () => {
    created = true;
    return json(row);
  });
  render(<CredentialsPage />);
  await click("Create credential");
  const dialog = within(await screen.findByRole("dialog"));
  fill("Name", row.key);
  await choose("Credential type", "AWS IAM role (OIDC)");
  expect(dialog.queryByLabelText("Secret value")).toBeNull();
  fill("Role ARN", awsRoleArn);
  fill("Allowed hosts", input.allowedHosts[0]);
  fireEvent.click(dialog.getByRole("button", { name: "Create credential" }));
  for (const value of [awsRoleArn, ...Object.values(awsOidc)]) await screen.findByText(value);
  expect(writes[0]).toMatchObject({ path: path + "/audit", method: "PUT" });
  expect(writes[0].body).toEqual(input);
  expect(writes[0].headers.get("If-None-Match")).toBe("*");
  await click("Close");
  const edit = await action(row.key, "Edit");
  expect(edit.getByLabelText<HTMLInputElement>("Role ARN").readOnly).toBe(true);
  const hosts = [...input.allowedHosts, "monitoring.us-east-1.amazonaws.com"];
  fill("Allowed hosts", hosts.join(", "));
  fireEvent.click(edit.getByRole("button", { name: "Edit credential" }));
  await waitFor(() => expect(writes[1]?.body).toEqual({ ...input, allowedHosts: hosts }));
});

it.each([["Anthropic", "display_name"], ["OpenAI", "name"]])("saves %s vaults and write-only bearer credentials", async (service, field) => {
  const base = `/console/${service.toLowerCase()}/v1/vaults`;
  const writes = stub(url => url.startsWith(path) ? { credentials: [] } : { data: url.startsWith(base + "?") ? [{ id: "vlt", [field]: "Demo" }] : [] });
  render(<CredentialsPage />);
  await choose("Credential store", service + " vaults");
  await click("Create vault");
  fill("Name", "Work");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create vault" }));
  await waitFor(() => expect(writes[0]).toMatchObject({ path: base, method: "POST", body: { [field]: "Work" } }));
  await click("Demo");
  await click("Create credential");
  fill("Name", "Remote");
  fill("MCP server URL", "https://remote.example.com/mcp");
  fill("Secret value", secret);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create credential" }));
  await waitFor(() => expect(writes[1]).toMatchObject({ path: base + "/vlt/credentials", method: "POST",
    body: { [field]: "Remote", auth: { type: "static_bearer", mcp_server_url: "https://remote.example.com/mcp", token: true } } }));
});

it("attaches by name on a definition, removes a prior attachment, and saves the MCP reference", async () => {
  const server = { name: "reports", url: "https://audit.example.com/mcp", headers: { "X-Workspace": "***" } };
  const def = { slug: "reporter", config: { credentials: [{ credential: "old" }], mcpServers: [server] } };
  const writes = stub(url => url === "/console/v2/definitions" ? { definitions: [def] } : url === "/console/v2/definitions/reporter" ? def
    : url === path + "?limit=100" ? { credentials: [credential] } : url.endsWith("models") ? [] : { agents: [], channels: [] });
  render(<DefinitionsPage />);
  await click("reporter");
  fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
  await click("Detach old");
  await click("Attach credential");
  await screen.findByText("Choose credential");
  await choose("Credential to attach", "audit · AUDIT");
  await choose("reports bearer credential", "audit");
  await click("Save");
  await waitFor(() => expect(writes[0]).toMatchObject({ path: "/console/v2/definitions/reporter", method: "PUT", body: {
    credentials: [{ credential: "audit" }], mcpServers: [{ ...server, auth: { type: "credential", credential: "audit" } }],
  } }));
});

it("shows only the validation verdict for Anthropic OAuth and archives by exact credential id", async () => {
  const base = "/console/anthropic/v1/vaults";
  const cred = { id: "vcrd", display_name: "Private", auth: { type: "mcp_oauth" } };
  const writes = stub(url => url.startsWith(path) ? { credentials: [] } : { data: url.startsWith(base + "?")
    ? [{ id: "vlt", display_name: "Demo" }] : [cred] }, () => json({ status: "invalid", mcp_probe: { body: secret } }));
  render(<CredentialsPage />);
  await choose("Credential store", "Anthropic vaults");
  await click("Demo");
  const validate = await action("Private", "Validate");
  fireEvent.click(validate.getByRole("button", { name: "Validate credential" }));
  expect((await validate.findByRole("status")).textContent).toBe("Credential status is invalid.");
  expect(document.body.textContent?.includes(secret)).toBe(false);
  await click("Close");
  const archive = await action("Private", "Archive");
  fireEvent.click(archive.getByRole("button", { name: "Archive credential" }));
  await waitFor(() => expect(writes.map(write => write.path)).toEqual([
    base + "/vlt/credentials/vcrd/mcp_oauth_validate", base + "/vlt/credentials/vcrd/archive",
  ]));
});
