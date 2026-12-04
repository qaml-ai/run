import { useCallback, useRef } from "react";
import { cn } from "@/lib/utils";
import { useMotifLoop } from "@/hooks/use-motif-loop";
import { DitherBuffer, hash2, heroPalette, type HeroTheme } from "./core";

export type DitherSurfaceProps = {
  theme?: HeroTheme;
  paused?: boolean;
  className?: string;
  /** Phase seed so multiple instances don't sync. */
  seed?: number;
  /** Palette contrast 0..1 — use TONES.ambient under copy, TONES.full bare. */
  strength?: number;
};

const CELL = 5;
const QSTEPS = 13;

export type DitherState = {
  buf: DitherBuffer;
  jit: Float32Array;
  bCols: number;
  bRows: number;
  w: number;
  h: number;
  time: number;
};

export function ensureBlocks(s: DitherState, sup: number) {
  const bCols = Math.ceil(s.buf.cols / sup);
  const bRows = Math.ceil(s.buf.rows / sup);
  if (s.bCols === bCols && s.bRows === bRows && s.jit.length === bCols * bRows) {
    return;
  }
  s.bCols = bCols;
  s.bRows = bRows;
  s.jit = new Float32Array(bCols * bRows);
  for (let by = 0; by < bRows; by++) {
    for (let bx = 0; bx < bCols; bx++) {
      s.jit[by * bCols + bx] = (hash2(bx * 7 + 1, by * 13 + 5) - 0.5) * (1.2 / QSTEPS);
    }
  }
}

export function writeBlock(s: DitherState, sup: number, bx: number, by: number, v: number) {
  const { cols, rows, field } = s.buf;
  const { bCols, jit } = s;
  v = Math.round((v + jit[by * bCols + bx]) * QSTEPS) / QSTEPS;
  if (v < 0) v = 0;

  const x0 = bx * sup;
  const y0 = by * sup;
  const x1 = Math.min(cols, x0 + sup);
  const y1 = Math.min(rows, y0 + sup);
  for (let y = y0; y < y1; y++) {
    const base = y * cols;
    for (let x = x0; x < x1; x++) field[base + x] = v;
  }
}

export function DitherSurface<Variant extends string>({
  family, variant, render, initialTime,
  theme = "dark",
  paused = false,
  className,
  seed = 0,
  strength = 1,
}: DitherSurfaceProps & {
  family: "aurora" | "liquid";
  variant: Variant;
  render: (state: DitherState, variant: Variant, seed: number) => void;
  initialTime: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef<DitherState | null>(null);
  if (!stateRef.current) {
    stateRef.current = {
      buf: new DitherBuffer(CELL),
      jit: new Float32Array(0),
      bCols: 0,
      bRows: 0,
      w: 1,
      h: 1,
      time: 0,
    };
  }

  const paint = useCallback(
    (dt: number) => {
      const s = stateRef.current;
      const ctx = canvasRef.current?.getContext("2d");
      if (!s || !ctx) return;
      s.time += dt;
      render(s, variant, seed);
      s.buf.flush(ctx, s.w, s.h, heroPalette(theme, strength));
    },
    [render, variant, theme, seed, strength],
  );

  useMotifLoop({
    slug: `dither-${family}-${variant}-${seed}`,
    containerRef,
    paused,
    maxDpr: 2,
    onResize: (width, height, dpr) => {
      const canvas = canvasRef.current;
      const s = stateRef.current;
      if (!canvas || !s) return;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.getContext("2d")?.setTransform(dpr, 0, 0, dpr, 0, 0);
      s.w = width;
      s.h = height;
      s.buf.resize(width, height);
      s.bCols = 0;
      if (s.time === 0) s.time = initialTime;
    },
    onFrame: (dt) => paint(dt),
    renderStill: () => paint(0),
  });

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative isolate size-full overflow-hidden",
        theme === "light" ? "bg-[#f6f4ee]" : "bg-[#0b0b0c]",
        className,
      )}
    >
      <canvas ref={canvasRef} className="absolute inset-0 block size-full" aria-hidden />
    </div>
  );
}
