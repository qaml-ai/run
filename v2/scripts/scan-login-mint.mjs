import { open, unlink } from "node:fs/promises";

const mcpPath = "/ops/scan-login/mcp";
const [output, ...extra] = process.argv.slice(2);
const adminToken = process.env.SCAN_LOGIN_ADMIN_TOKEN;

function parseEndpoint(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin !== "https://run.camelai.com" || url.username || url.password || /[?#]/.test(url.href)) return null;
    if (url.pathname !== "/" && url.pathname !== mcpPath) return null;
    return new URL(mcpPath, url);
  } catch {
    return null;
  }
}

async function mint(endpoint, output, adminToken) {
  const file = await open(output, "wx", 0o600);
  let result;
  let expiresAt;
  try {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "scan_login_mint", arguments: {} },
        }),
      });
      if (!response.ok) throw new Error("Scan administration request failed");
      const reply = await response.json();
      result = reply?.result?.structuredContent;
      expiresAt = new Date(result?.expiresAt);
      if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || reply.error || reply.result?.isError ||
          typeof result?.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.token) ||
          typeof result.id !== "string" || !/^[0-9a-f]{32}$/.test(result.id) ||
          !Number.isSafeInteger(result.expiresAt) || !Number.isFinite(expiresAt.getTime())) {
        throw new Error("Invalid mint response");
      }
      await file.writeFile(`${result.token}\n`);
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(output).catch(() => {});
    throw error;
  }
  console.log(`Wrote scan token ${result.id} to the requested file. Expires ${expiresAt.toISOString()}.`);
}

const endpoint = parseEndpoint(process.env.SCAN_LOGIN_OPS_URL);
if (!output || extra.length || !endpoint || !adminToken?.trim()) {
  console.error("Set SCAN_LOGIN_OPS_URL to https://run.camelai.com and SCAN_LOGIN_ADMIN_TOKEN in your environment. Run node v2/scripts/scan-login-mint.mjs <new-token-file>.");
  process.exitCode = 2;
} else {
  try {
    await mint(endpoint, output, adminToken);
  } catch {
    console.error("Could not mint and write the scan token. Check the scan account configuration, credential and output file path.");
    process.exitCode = 1;
  }
}
