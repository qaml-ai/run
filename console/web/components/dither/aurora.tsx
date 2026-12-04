import { memo } from "react";
import { DitherSurface, ensureBlocks, writeBlock, type DitherState, type DitherSurfaceProps } from "./surface";

/**
 * DitherAurora — adopted Stream brand fields (from the motif port lab).
 *
 * - silk:    long horizontal bands warped by a slow phrase + focal bloom.
 *            Role: section banners and page headers.
 * - curtain: aurora rays hanging from a wavy top edge, swaying slowly.
 *            Role: empty states, transitions, tall moment-pieces.
 *
 * Anti-flicker architecture: the field is computed on a SUPER-cell block
 * grid, each block's value is quantized to QSTEPS discrete levels, and the
 * only randomness is a STATIC per-block jitter. A block holds one stable
 * dither pattern until its level actually steps. No per-frame grain.
 */

export type DitherAuroraVariant = "silk" | "curtain";

export type { DitherSurfaceProps } from "./surface";

const SUPER: Record<DitherAuroraVariant, number> = { silk: 2, curtain: 3 };

function render(s: DitherState, variant: DitherAuroraVariant, seed: number) {
  const { cols, rows } = s.buf;
  const sup = SUPER[variant];
  ensureBlocks(s, sup);
  const { bCols, bRows } = s;
  const t = s.time + seed * 47.31;
  const S = 3.0 / Math.max(cols, rows);

  let tops: Float32Array | null = null;
  let lens: Float32Array | null = null;
  let shim: Float32Array | null = null;
  if (variant === "curtain") {
    tops = new Float32Array(bCols);
    lens = new Float32Array(bCols);
    shim = new Float32Array(bCols);
    for (let bx = 0; bx < bCols; bx++) {
      const sx = (bx + 0.5) * sup * S;
      tops[bx] =
        rows *
        (0.08 +
          0.07 * Math.sin(sx * 2.6 + t * 0.21) +
          0.05 * Math.sin(sx * 5.3 - t * 0.13 + 1.4));
      lens[bx] = rows * (0.78 + 0.18 * Math.sin(sx * 3.4 + t * 0.09 + 2.2));
      const comb = Math.pow(
        0.5 + 0.5 * Math.sin(sx * 10.5 + 1.6 * Math.sin(sx * 2.9 + t * 0.24)),
        3,
      );
      shim[bx] =
        (0.18 + 0.95 * comb) * (0.86 + 0.14 * Math.sin(t * 0.55 + bx * 0.9));
    }
  }

  const phA = Math.sin(t * 0.14);
  const fx = cols * (0.62 + 0.1 * Math.sin(t * 0.05));
  const fy = rows * (0.42 + 0.12 * Math.cos(t * 0.041));
  const irx = 1 / (cols * 0.34);
  const iry = 1 / (rows * 0.55);

  for (let by = 0; by < bRows; by++) {
    const yC = (by + 0.5) * sup;
    for (let bx = 0; bx < bCols; bx++) {
      const xC = (bx + 0.5) * sup;
      let v = 0;

      if (variant === "silk") {
        const sx = xC * S;
        const sy = yC * S * 3.1;
        const warp =
          0.9 * Math.sin(sx * 0.8 + t * 0.11) +
          0.5 * Math.sin(sx * 1.7 - t * 0.07 + phA);
        const band = Math.sin(sy + warp + phA * 0.6);
        const band2 = Math.sin(sy * 0.53 - warp * 0.7 + t * 0.05 + 2.1);
        const dx = (xC - fx) * irx;
        const dy = (yC - fy) * iry;
        const bloom = Math.exp(-(dx * dx + dy * dy));
        v =
          0.1 +
          0.26 * Math.pow(Math.max(0, band), 1.6) +
          0.13 * Math.pow(Math.max(0, band2), 2) +
          0.22 * bloom;
      } else {
        const drop = (yC - tops![bx]) / lens![bx];
        v = 0.025;
        if (drop > 0) {
          const env = Math.max(0, 1 - drop);
          v += Math.pow(env, 1.35) * 0.62 * shim![bx] + Math.pow(env, 6) * 0.1;
        } else {
          v += Math.exp(drop * 4.5) * 0.3 * shim![bx];
        }
      }

      writeBlock(s, sup, bx, by, v);
    }
  }
}

function DitherAuroraInner(props: DitherSurfaceProps & { variant: DitherAuroraVariant }) {
  return <DitherSurface {...props} family="aurora" render={render} initialTime={20} />;
}

export const DitherAurora = memo(DitherAuroraInner);
