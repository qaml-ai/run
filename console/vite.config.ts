import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/postcss";
import { fileURLToPath } from "node:url";

// The onboarding documents camelrun-v2-ingress serves at /SKILL.md, /llms.txt and /llms-full.txt (V2-L8). Emitted into the
// build, so they land in console/dist after emptyOutDir clears it and ship as static assets, not in the ingress bundle.
const ONBOARDING_DOCUMENTS = ["SKILL.md", "llms.txt", "llms-full.txt"];
function onboardingDocuments(): Plugin {
  return {
    name: "camelrun-onboarding-documents",
    apply: "build",
    generateBundle() {
      for (const fileName of ONBOARDING_DOCUMENTS) {
        const path = fileURLToPath(new URL(`../docs/${fileName}`, import.meta.url));
        this.addWatchFile(path);
        this.emitFile({ type: "asset", fileName, source: readFileSync(path, "utf8") });
      }
      const path = fileURLToPath(new URL("../docs/assets/social-preview.png", import.meta.url));
      this.addWatchFile(path);
      this.emitFile({ type: "asset", fileName: "social-preview.png", source: readFileSync(path) });
    },
  };
}

// Built into console/dist and served by camelrun-v2-ingress at /console/.
export default defineConfig({
  root: fileURLToPath(new URL("./web", import.meta.url)),
  base: "/console/",
  plugins: [react(), onboardingDocuments()],
  define: { "import.meta.env.VITE_CONSOLE_BUILD": JSON.stringify(process.env.AGENT_RELEASE ?? `build-${Date.now().toString(36)}`) },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./web", import.meta.url)),
    },
  },
  css: { postcss: { plugins: [tailwind()] } },
  // Fonts stay files: inlined as data: URIs, the console's CSP (fonts from 'self') would block them.
  // admin.html is the team's ops dashboard served at /ops/ by camelrun-v2-ingress.
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    rollupOptions: {
      // Group only controls used by both initial entries. Keep console data and
      // cards separate so the ops dashboard doesn't preload the whole sidebar.
      output: {
        codeSplitting: {
          groups: [
            {
              name: "shared", tags: ["$initial"],
              test: /preload-helper|node_modules\/react-dom|web\/components\/ui\/(button|collapsible|dialog|input|logo|skeleton|switch|tabs|tooltip)\.tsx$/,
            },
            {
              name: "shell", tags: ["$initial"],
              test: /web\/(lib\/(agents|api|onboarding|format|status)\.ts|components\/ui\/card\.tsx)$/,
            },
          ],
        },
      },
      input: {
        main: fileURLToPath(new URL("./web/index.html", import.meta.url)),
        admin: fileURLToPath(new URL("./web/admin.html", import.meta.url)),
      },
    },
    assetsInlineLimit: file => /\.(woff2?|ttf|otf)$/.test(file) ? false : undefined,
  },
  server: {
    proxy: {
      "/console/v2": "http://127.0.0.1:8787",
      "/console/auth": "http://127.0.0.1:8787",
      "/ops/api": "http://127.0.0.1:8787",
      "/v2": "http://127.0.0.1:8787",
    },
  },
});
