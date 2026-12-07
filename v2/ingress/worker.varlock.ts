// SPIKE (do not merge): the ingress entry with Varlock's Cloudflare runtime (reads __VARLOCK_ENV, validates, patches
// console and Response for redaction and leak prevention). Must stay the first import.
import "@varlock/cloudflare-integration/init";
export { default } from "./index.ts";
