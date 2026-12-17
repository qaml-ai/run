import { CodeBlock } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { isLegacyChannel, type Channel } from "@/lib/api";
import { usePreview } from "@/lib/preview";
import { LIMITS, PREVIEW_LIMITS, Steps, Step } from "./shared";

// ---- how to use an HTTP channel (or an older webhook row)

function SigningHelp({ url }: { url: string }) {
  const code = `import { createHmac } from "node:crypto";

// Sign the exact body you send, with this channel's signing secret.
const body = JSON.stringify({ text: "Where is order 1042?", threadId: "customer-81" });
const signature = createHmac("sha256", process.env.CHANNEL_SECRET).update(body).digest("hex");

await fetch("${url}", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-CamelRun-Signature": signature },
  body,
});`;
  return (
    <Disclosure title="Sign requests instead of sending your API key">
      <p className="text-muted-foreground text-[13px]/5">
        For a service that can't hold your API key. It works if the channel has a signing secret: put a SHA-256 signature of the body in an <code className="text-foreground font-mono text-xs">X-CamelRun-Signature</code> header.
      </p>
      <CodeBlock code={code} filename="send.ts" language="typescript" />
    </Disclosure>
  );
}

/** How to send an HTTP channel (or an older email webhook) messages: three steps. */
export function HttpSteps({ channel, url }: { channel: Channel; url: string }) {
  const preview = usePreview();
  const email = channel.kind === "email";
  const perUser = channel.scope === "user";
  const reply = channel.outboundUrl;
  const example = email
    ? `URL=${url}

curl -X POST "$URL" \\
  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "from": "ada@example.com",
    "subject": "Charged twice",
    "text": "Hi, I was charged twice for November.",
    "threadId": "<first-message-id@example.com>"
  }'`
    : `URL=${url}

curl -X POST "$URL" \\
  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"text": "Where is order 1042?", ${perUser ? '"endUser": "customer-81"' : '"threadId": "customer-81"'}}'`;
  return (
    <>
      <Steps>
        <Step n={1}>
          <p>{email ? "Post each email as JSON:" : "Post a message as JSON:"}</p>
          <CodeBlock code={example} language="curl" />
        </Step>
        <Step n={2}>
          <p>
            {perUser
              ? <>Each <code>endUser</code> gets {preview ? "a session" : "an agent"} of their own, which remembers them.</>
              : <>Messages with the same <code>threadId</code> go to the same {preview ? "session" : "agent"}, which remembers the conversation.</>}
            {email
              ? " Use one per email thread, such as the first message's Message-ID."
              : perUser ? "" : ` Leave it out and every message goes to one shared ${preview ? "session" : "agent"}.`}
          </p>
        </Step>
        <Step n={3}>
          <p>
            The response waits for the run and includes the agent's <code>reply</code>.
            {!isLegacyChannel(channel) && <> Add <code>?stream=1</code> to get the reply as it's written.</>}
            {reply
              ? <> Each reply is also posted to your reply URL as JSON{email ? ", for you to send as an email." : "."}</>
              : email ? " Send it to the person as an email." : ""}
          </p>
        </Step>
      </Steps>
      <SigningHelp url={url} />
    </>
  );
}

/** An older Slack webhook row: point Slack's events at it, then say hello. */
export function SlackWebhookSteps() {
  return (
    <Steps>
      <Step n={1}>
        <p>
          In your Slack app, open <strong>Event Subscriptions</strong>, turn events on and paste the request URL above; Slack
          checks it straight away. Under <strong>Subscribe to bot events</strong>, add <code>app_mention</code> and save.
        </p>
      </Step>
      <Step n={2}>
        <p>In Slack, invite the app to the channel its incoming webhook posts to (<code>/invite @your-app</code>), then mention it. It answers in a thread under your message.</p>
      </Step>
    </Steps>
  );
}

export function CantDoYet({ channel }: { channel: Channel }) {
  const preview = usePreview();
  const key = isLegacyChannel(channel) ? `legacy-${channel.kind}` : channel.adapter!;
  const limits = (preview ? PREVIEW_LIMITS : LIMITS)[key];
  if (!limits) return null;
  return (
    <Disclosure title="What this channel can't do yet" reveal>
      <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5">
        {limits.map(limit => <li key={limit}>{limit}</li>)}
      </ul>
    </Disclosure>
  );
}
