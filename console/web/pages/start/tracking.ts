import { useEffect, useRef } from "react";
import type { ChatTool, CodingTool } from "@/lib/get-started";
import { setOnboardingProgress, trackOnboarding } from "@/lib/onboarding-events";
import { choosePath, setupRuns, type Origin } from "@/lib/setup-runs";

export const toolId = (tool: ChatTool | CodingTool) => tool === "claude-code" ? "claude_code" : tool;

export function chosePath() {
  if (!setupRuns().chosen) {
    if (!setupRuns().arrived && !setupRuns().success) setOnboardingProgress(1);
    choosePath();
  }
}

// Record actual screen transitions. Replaying an effect or refreshing a run is not a new view.
type Screen = "first" | "where" | "handoff" | "website" | "suggestions" | "demo" | "code" | "setup_done";
export function useScreen(screen?: Screen, option?: Origin) {
  const previous = useRef<string>(undefined);
  useEffect(() => {
    const key = screen && screen + (option ?? "");
    if (key === previous.current) return;
    previous.current = key;
    if (!screen) return;
    if (screen !== "first") chosePath();
    trackOnboarding({ type: "view", screen, option });
    if (screen === "website" || screen === "suggestions" || screen === "demo") {
      trackOnboarding({ type: "step_open", step: screen, option: "auto" });
    }
  }, [screen, option]);
}

export function useOpenStep(step?: "connect" | "prompt" | "key" | "code") {
  const previous = useRef<string>(undefined);
  useEffect(() => {
    if (!step || previous.current) return;
    previous.current = step;
    trackOnboarding({ type: "step_open", step, option: "auto" });
  }, [step]);
}
