# Sourced by deploy.yml after the stale/superseded checks. Read git's NUL-delimited paths on stdin.
# V2-L61: plan runs before dependency installation. Keep it cheap and check these filters against
# esbuild's import graph in v2/tests/deploy-selection.test.ts, where the build tools are installed.
worker=${FORCE_WORKER:-false}
containers=${FORCE_CONTAINERS:-false}
ingress=${FORCE_INGRESS:-false}
svg_renderer=${FORCE_SVG_RENDERER:-false}
codemode_sandbox=${FORCE_CODEMODE_SANDBOX:-false}
ops_mcp=${FORCE_OPS_MCP:-false}

if [[ "$deploy_all" == true ]]; then
  worker=true ingress=true svg_renderer=true codemode_sandbox=true ops_mcp=true
fi

while IFS= read -r -d '' path; do
  case "$path" in
    v2/package.json|v2/package-lock.json|v2/tsconfig.json)
      worker=true ingress=true svg_renderer=true codemode_sandbox=true ops_mcp=true ;;
    shared/*|tsconfig.json) worker=true ops_mcp=true ;;
    v2/shared/*) worker=true ingress=true ops_mcp=true ;;

    # The API builds each guest script with scriptWithBytes, and shares limits with the renderer.
    v2/codemode-sandbox/src/*) worker=true codemode_sandbox=true ;;
    v2/codemode-sandbox/*) codemode_sandbox=true ;;
    v2/svg-renderer/limits.ts|v2/worker/src/lib/image-header.ts|v2/worker/src/lib/crc32.ts)
      worker=true svg_renderer=true ;;
    v2/svg-renderer/*) svg_renderer=true ;;
    v2/worker/*|v2/config/*|v2/scripts/split-build.mjs) worker=true ;;
    v2/ops-mcp/*) ops_mcp=true ;;

    # console/vite.config.ts also copies these assets to console/dist.
    v2/ingress/*|console/*|packages/*|package.json|package-lock.json) ingress=true ;;
    docs/SKILL.md|docs/llms.txt|docs/llms-full.txt|docs/assets/social-preview.png) ingress=true ;;

    # Each image rollout sends the container hosts cold (9-13 s first boots). Exclude tests,
    # test data, docs and scripts. Use deploy_containers for a Wrangler-only image change.
    v2/camelfsd/*)
      case "$path" in
        *_test.go|*/testdata/*|*.md|v2/camelfsd/scripts/*) ;;
        *) containers=true ;;
      esac ;;
  esac
done

if [[ "$containers" == true ]]; then worker=true; fi
