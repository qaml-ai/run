/** camelAI's production ingress settings, for tests that call the ingress with run.camelai.com URLs. */
export const CAMELAI_HOSTS = "run.camelai.com,agents.camelai.dev";
export const CAMELAI_INGRESS = { PUBLIC_HOSTNAMES: CAMELAI_HOSTS, OPS_ALLOWED_EMAIL_DOMAINS: "camelai.com,qaml.ai" };
