import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { ErrorAlert, TabIntro } from "@/components/common";
import { RowMenu } from "@/components/row-menu";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { api, ApiError, useApi } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { usePreview } from "@/lib/preview";

// The public metadata shared by the native credential and vendor vault lists and detail views.
interface Entry {
  id: string;
  key?: string;
  name?: string;
  display_name?: string;
  envName?: string;
  allowedHosts?: string[];
  awsRoleArn?: string;
  awsOidc?: { issuer: string; audience: string; subject: string };
  inject?: string[];
  rotatedAt?: number;
  auth?: { type: string; secret_name?: string; mcp_server_url?: string };
}
interface Page { credentials?: Entry[]; data?: Entry[]; next?: string; next_page?: string; has_more?: boolean; last_id?: string }
type Action = "Create" | "Edit" | "Rename" | "Rotate" | "Archive" | "Delete" | "Details" | "Validate";
type Target = { store: string; vault?: Entry };
const label = (row: Entry) => row.key ?? row.name ?? row.display_name ?? row.id;

function destination(entry: Entry) {
  if (entry.allowedHosts) return entry.allowedHosts.join(", ");
  if (entry.auth?.mcp_server_url) return new URL(entry.auth.mcp_server_url).hostname;
  return entry.auth?.secret_name ?? "–";
}

export function CredentialsPage() {
  const [store, setStore] = useState("native");
  const [vault, setVault] = useState<Entry>();
  return <>
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <Select value={store} onValueChange={value => { setStore(value); setVault(undefined); }}>
        <SelectTrigger aria-label="Credential store"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="native">camelRun credentials</SelectItem>
          <SelectItem value="anthropic">Anthropic vaults</SelectItem>
          <SelectItem value="openai">OpenAI vaults</SelectItem>
        </SelectContent>
      </Select>
      {vault && <>
        <Button variant="link" onClick={() => setVault(undefined)}>All vaults</Button>
        <span className="text-sm font-medium">{label(vault)}</span>
      </>}
    </div>
    <Collection key={store + vault?.id} store={store} vault={vault} openVault={setVault} />
  </>;
}

function Collection({ store, vault, openVault }: Target & { openVault: (row: Entry) => void }) {
  const preview = usePreview();
  const native = store === "native";
  const anthropic = store === "anthropic";
  const kind = native || vault ? "credential" : "vault";
  const [cursor, setCursor] = useState("");
  const [editing, edit] = useState<{ action: Action; row?: Entry }>();
  const base = anthropic ? "/console/anthropic/v1/vaults" : "/console/openai/v1/vaults";
  const collection = native ? "/v2/credentials" : vault ? `${base}/${encodeURIComponent(vault.id)}/credentials` : base;
  const param = native ? "cursor" : anthropic ? "page" : "after";
  const { data, error, loading, reload } = useApi<Page>(`${collection}?limit=50${cursor ? "&" + param + "=" + encodeURIComponent(cursor) : ""}`);
  const rows = data?.credentials ?? data?.data;
  const next = data?.next ?? data?.next_page ?? (data?.has_more ? data.last_id : undefined);
  return <>
    <TabIntro action={<Button onClick={() => edit({ action: "Create" })}><Plus />Create {kind}</Button>}>
      {native ? preview
        ? "Attach these by name to an agent or a session. Values stay hidden after saving."
        : "Attach these by name in agent settings or in a definition. Values stay hidden after saving."
        : vault ? "Sessions using this vault can use its credentials." : "Use a vault ID to share credentials with sessions."}
    </TabIntro>
    <ErrorAlert error={error} />
    {loading ? <p role="status">Loading…</p> : rows && (
      <TableFrame><Table>
        <TableHeader><TableRow>
          <TableHead>Name</TableHead>
          {kind === "credential" && <><TableHead>{native ? "Variable" : "Type"}</TableHead><TableHead>Destination</TableHead></>}
          <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
        </TableRow></TableHeader>
        <TableBody>
          {rows.length === 0 && <TableRow><TableCell colSpan={4}>No {kind}s on this page.</TableCell></TableRow>}
          {rows.map(row => {
            const actions: Action[] = ["Details"];
            if (native) actions.push(row.awsRoleArn ? "Edit" : "Rotate");
            else if (!vault) actions.push("Rename");
            else if (row.auth?.type !== "wag") actions.push("Rotate");
            if (anthropic && row.auth?.type === "mcp_oauth") actions.push("Validate");
            if (anthropic) actions.push("Archive");
            actions.push("Delete");
            return <TableRow key={row.id} lines={2}>
              <TableCell>
                <TableName><button type="button" className="cursor-pointer hover:underline"
                  onClick={() => kind === "vault" ? openVault(row) : edit({ action: "Details", row })}>{label(row)}</button></TableName>
                <TableMeta className="font-mono">{row.awsRoleArn ? "AWS role · " : ""}{row.id}</TableMeta>
              </TableCell>
              {kind === "credential" && <>
                <TableCell className="font-mono">{row.envName ?? row.auth?.type}</TableCell>
                <TableCell className="max-w-72 whitespace-normal">{destination(row)}</TableCell>
              </>}
              <TableCell><RowMenu label={`Actions for ${label(row)}`} items={actions.map(action => ({
                label: action, destructive: action === "Delete" || action === "Archive", onSelect: () => edit({ action, row }),
              }))} /></TableCell>
            </TableRow>;
          })}
        </TableBody>
      </Table></TableFrame>
    )}
    <div className="mt-3 flex gap-2">
      {cursor && <Button variant="outline" onClick={() => setCursor("")}>First page</Button>}
      {next && <Button disabled={loading} variant="outline" onClick={() => setCursor(next)}>Next page</Button>}
    </div>
    {editing && <Editor {...editing} store={store} vault={vault} close={() => edit(undefined)}
      saved={created => { edit(created ? { action: "Details", row: created } : undefined); setCursor(""); if (!cursor) void reload(); }} />}
  </>;
}

function auditScope(scope?: string, preview = false) {
  if (preview && scope?.startsWith("agent:")) return `session ${scope.slice("agent:".length)}`;
  if (preview && scope?.startsWith("definition:")) return `agent ${scope.slice("definition:".length)}`;
  return scope;
}

function Editor({ store, vault, row, action, close, saved }: Target & {
  row?: Entry; action: Action; close: () => void; saved: (created?: Entry) => void;
}) {
  const preview = usePreview();
  const native = store === "native";
  const anthropic = store === "anthropic";
  const kind = native || vault ? "credential" : "vault";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [type, setType] = useState(row?.auth?.type ?? "static_bearer");
  const [aws, setAws] = useState(!!row?.awsRoleArn);
  const details = action === "Details";
  const destructive = action === "Delete" || action === "Archive";
  const base = anthropic ? "/console/anthropic/v1/vaults" : "/console/openai/v1/vaults";
  const collection = vault ? `${base}/${encodeURIComponent(vault.id)}/credentials` : base;
  const entry = `${collection}/${encodeURIComponent(row?.id ?? "")}`;
  const keyPath = `/v2/credentials/${encodeURIComponent(row?.key ?? "")}`;
  const detail = useApi<Entry>(details ? native ? keyPath : entry : undefined);
  const audit = useApi<{ events: { id: string; at: number; action: string; scope?: string }[] }>(
    details && native ? `${keyPath}/audit?limit=10` : undefined,
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    // Keep write-only input out of drafts and clear the field before sending.
    const fields = new FormData(event.currentTarget);
    const field = (key: string) => String(fields.get(key) ?? "").trim();
    const secret = String(fields.get("secret") ?? "");
    const input = event.currentTarget.elements.namedItem("secret");
    if (input instanceof HTMLInputElement) input.value = "";
    setBusy(true);
    setError(undefined);
    try {
      if (action === "Delete") {
        await api(native ? keyPath : entry, { method: "DELETE" });
      } else if (action === "Archive") {
        const path = `/console/anthropic/v1/vaults/${encodeURIComponent(vault?.id ?? row!.id)}`;
        await api(vault ? `${path}/credentials/${encodeURIComponent(row!.id)}/archive` : `${path}/archive`, { method: "POST", body: {} });
      } else if (action === "Validate") {
        const result = await api<{ status: string }>(`/console/anthropic/v1/vaults/${encodeURIComponent(vault!.id)}/credentials/${encodeURIComponent(row!.id)}/mcp_oauth_validate`, { method: "POST", body: {} });
        setStatus(["valid", "invalid"].includes(result.status) ? result.status : "unknown");
        return;
      } else if (native) {
        const name = row?.key ?? field("name");
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name)) {
          setError("Use up to 128 letters, numbers, hyphens or underscores. Start with a letter or number.");
          return;
        }
        const result = await api<Entry>(`/v2/credentials/${encodeURIComponent(name)}`, {
          method: "PUT", headers: row ? undefined : { "If-None-Match": "*" },
          body: action === "Rotate" ? { value: secret } : {
            ...(aws ? { awsRoleArn: row?.awsRoleArn ?? field("role") } : { value: secret }),
            envName: field("env"), allowedHosts: field("hosts").split(/[\s,]+/).filter(Boolean),
          },
        });
        if (aws && !row) return saved(result);
      } else {
        const body: Record<string, unknown> = {};
        if (!row || !vault) body[anthropic ? "display_name" : "name"] = field("name");
        if (vault) {
          if (type === "custom") body.auth = JSON.parse(secret);
          else {
            const key = type === "environment_variable" ? "secret_value" : type === "mcp_oauth" ? "access_token" : "token";
            body.auth = { type, [key]: secret, ...(!row && { mcp_server_url: field("url") }) };
          }
        }
        await api(row ? entry : collection, { method: "POST", body });
      }
      saved();
    } catch (caught) {
      // Neither a JSON parser diagnostic nor a vendor error may repeat secret input.
      setError(caught instanceof SyntaxError ? "Enter a valid JSON auth object."
        : caught instanceof ApiError && caught.code === "credential_exists" ? "That name is taken. Choose another or rotate the existing credential."
        : "Could not complete the request. Check your inputs and access, then try again.");
    } finally {
      setBusy(false);
    }
  }

  const title = `${action} ${kind}`;
  const showName = !row || action === "Rename";
  const write = action === "Create" || action === "Rotate";
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent mobile="sheet" className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{details ? "Details" : title}</DialogTitle>
        <DialogDescription>{row ? `${label(row)} · ${row.id}` : "Names are visible to others on this account."}</DialogDescription>
      </DialogHeader>
      <ErrorAlert error={error ?? detail.error ?? audit.error} />
      {details ? <>
        {detail.loading && <p role="status">Loading…</p>}
        {detail.data && kind === "credential" && <div className="min-w-0 [overflow-wrap:anywhere]">
          <p>{detail.data.envName ?? detail.data.auth?.type} · {destination(detail.data)}</p>
          {detail.data.awsOidc ? <>
            <p className="mt-3 font-medium">AWS role trust</p>
            <p>Register this issuer and audience in IAM. Require exact matches for both audience and subject in the role trust policy.</p>
            <dl className="my-2 grid gap-1">
              <dt>Role ARN</dt><dd className="select-all font-mono">{detail.data.awsRoleArn}</dd>
              <dt>Issuer</dt><dd className="select-all font-mono">{detail.data.awsOidc.issuer}</dd>
              <dt>Audience (aud)</dt><dd className="select-all font-mono">{detail.data.awsOidc.audience}</dd>
              <dt>Subject (sub)</dt><dd className="select-all font-mono">{detail.data.awsOidc.subject}</dd>
            </dl>
            <p>For the AWS CLI, use the placeholder in <code>{detail.data.envName}</code> as <code>AWS_ACCESS_KEY_ID</code> and set <code>AWS_SECRET_ACCESS_KEY</code> to a dummy value. camelRun signs requests at the gateway.</p>
          </> : <>
            {detail.data.inject && <p>Injection in {detail.data.inject.join(", ")}</p>}
            {detail.data.rotatedAt && <p>Last rotated {formatDateTime(detail.data.rotatedAt)}</p>}
          </>}
        </div>}
        {audit.data && <div><p className="font-medium">Recent activity</p>
          {audit.data.events.map(e => <p key={e.id}>{formatDateTime(e.at)} · {e.action} {auditScope(e.scope, preview)}</p>)}
        </div>}
      </> : <form onSubmit={submit} className="grid gap-3">
        {destructive && <p>Anything using this {kind} will lose access. This cannot be undone.</p>}
        {showName && <Label className="grid">Name<Input name="name" required autoComplete="off" defaultValue={row && label(row)} /></Label>}
        {native && !row && <Select value={aws ? "aws" : "secret"} onValueChange={value => setAws(value === "aws")}>
          <SelectTrigger aria-label="Credential type"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="secret">Secret value</SelectItem>
            <SelectItem value="aws">AWS IAM role (OIDC)</SelectItem>
          </SelectContent>
        </Select>}
        {native && (!row || action === "Edit") && <>
          {aws && <Label className="grid">Role ARN<Input name="role" required readOnly={!!row} defaultValue={row?.awsRoleArn}
            placeholder="arn:aws:iam::123456789012:role/Monitor" /></Label>}
          <Label className="grid">Environment variable<Input key={aws ? "aws" : "secret"} name="env" required
            defaultValue={row?.envName ?? (aws ? "AWS_ACCESS_KEY_ID" : "")} placeholder="SERVICE_TOKEN" /></Label>
          <Label className="grid">Allowed hosts<Input name="hosts" required defaultValue={row?.allowedHosts?.join(", ")}
            placeholder={aws ? "cloudtrail.us-east-1.amazonaws.com" : "api.example.com, mcp.example.com"} /></Label>
          <p className="text-muted-foreground">{aws
            ? "Use exact regional hosts for CloudTrail, GuardDuty, CloudWatch (monitoring) or S3, separated by commas. Include the bucket host for virtual-hosted S3 requests."
            : "Only HTTPS request headers to these hosts can receive the value."}</p>
          {aws && !row && <p>After saving, use the issuer, audience and subject shown here to configure trust in AWS.</p>}
        </>}
        {vault && !row && <>
          <Select value={type} onValueChange={setType}>
            <SelectTrigger aria-label="Authentication type"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="static_bearer">Bearer token</SelectItem>
              <SelectItem value="mcp_oauth">OAuth access token</SelectItem>
              <SelectItem value="custom">Other auth (JSON)</SelectItem>
            </SelectContent>
          </Select>
          {type === "custom" ? <p>Use the {anthropic ? "Anthropic" : "OpenAI"} auth object for environment variables{anthropic && ", workload grants"} or OAuth with refresh.</p>
            : <Label className="grid">MCP server URL<Input name="url" type="url" required placeholder="https://example.com/mcp" /></Label>}
        </>}
        {write && !aws && kind === "credential" && <Label className="grid">{type === "custom" ? "Auth JSON" : "Secret value"}
          <Input key={type} type="password" required name="secret" autoComplete="new-password" minLength={native ? 8 : 1} />
        </Label>}
        {status && <p role="status">Credential status is {status}.</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
          <Button type="submit" disabled={busy} variant={destructive ? "destructive" : "default"}>{title}</Button>
        </DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>;
}
