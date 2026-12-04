import { memo } from "react";
import { hash2 } from "./core";
import { DitherSurface, ensureBlocks, writeBlock, type DitherState, type DitherSurfaceProps } from "./surface";

/**
 * DitherLiquid — adopted Stream brand fields (from the motif port lab).
 * The brand metaphor made literal: a Stream is moving water. These fields
 * TRANSLATE, which the chunky quantized medium renders like classic
 * pixel-game water.
 *
 * - current: a river seen from the bank — laminar shear flow, glints riding
 *            the fast mid-channel, two standing eddies. Highlights are
 *            deliberately capped below the palette's brightest step so the
 *            surface stays calm under copy.
 *            Role: the Stream hero surface.
 * - swell:   three layered ocean rollers crossing the frame, foam sparking
 *            on steep crests. Role: footer bands, section transitions.
 *
 * Same anti-flicker block architecture as DitherAurora.
 */

export type DitherLiquidVariant = "current" | "swell";

const SUPER: Record<DitherLiquidVariant, number> = { current: 2, swell: 3 };
/** Ceiling for current's field — keeps the top palette step rare. */
const CURRENT_MAX = 0.72;

function render(s: DitherState, variant: DitherLiquidVariant, seed: number) {
  const { cols, rows } = s.buf;
  const sup = SUPER[variant];
  ensureBlocks(s, sup);
  const { bCols, bRows } = s;
  const t = s.time + seed * 39.17;
  const S = 3.0 / Math.max(cols, rows);

  let surf: Float32Array | null = null;
  if (variant === "swell") {
    surf = new Float32Array(bCols * 3);
    for (let k = 0; k < 3; k++) {
      const base = rows * (0.32 + 0.21 * k);
      const amp = rows * (0.055 + 0.028 * k);
      const spd = 0.3 + 0.16 * k;
      const freq = (1.2 + 0.3 * k) * S * sup;
      for (let bx = 0; bx < bCols; bx++) {
        const ph = bx * freq;
        surf[k * bCols + bx] =
          base +
          amp * Math.sin(ph - t * spd + k * 1.9) +
          amp * 0.5 * Math.sin(ph * 2.3 - t * spd * 1.6 + k);
      }
    }
  }

  for (let by = 0; by < bRows; by++) {
    const yC = (by + 0.5) * sup;
    const yn = yC / rows;
    for (let bx = 0; bx < bCols; bx++) {
      const xC = (bx + 0.5) * sup;
      let v = 0;

      if (variant === "current") {
        // parabolic channel profile: fastest water mid-frame
        const prof = 4 * yn * (1 - yn);
        const flowX = xC * S * 0.55 - t * (0.35 + 0.85 * prof);
        const band = Math.sin(
          flowX * 2.0 + 1.1 * Math.sin(yC * S * 3.0 + 0.4 * Math.sin(flowX * 0.9)),
        );
        const glint = Math.pow(
          0.5 + 0.5 * Math.sin(flowX * 3.7 + yC * S * 1.2 + 2.0),
          6,
        );
        v =
          0.1 +
          0.24 * Math.pow(0.5 + 0.5 * band, 1.8) +
          0.15 * glint * prof;
        for (let e = 0; e < 2; e++) {
          const ex = cols * (e === 0 ? 0.3 : 0.76);
          const ey = rows * (e === 0 ? 0.36 : 0.62);
          const er = Math.min(cols, rows) * 0.13;
          const dx = (xC - ex) / er;
          const dy = (yC - ey) / er;
          const d2 = dx * dx + dy * dy;
          if (d2 < 4) {
            const swirl = Math.sin(
              2 * Math.atan2(dy, dx) + Math.sqrt(d2) * 4.5 - t * (e === 0 ? 1.0 : -0.8),
            );
            v += 0.13 * swirl * Math.exp(-d2 * 0.8);
          }
        }
        if (v > CURRENT_MAX) v = CURRENT_MAX;
      } else {
        v = 0.035; // sky
        for (let k = 0; k < 3; k++) {
          const sy = surf![k * bCols + bx];
          if (yC < sy) continue;
          const depth = (yC - sy) / rows;
          const body = 0.09 + 0.06 * k;
          const surface = Math.exp(-depth * 9) * (0.3 + 0.09 * k);
          const ahead = surf![k * bCols + Math.min(bCols - 1, bx + 1)];
          const slope = Math.abs(ahead - sy) / sup;
          const foam =
            slope > 0.4 && depth < 0.035 && hash2(bx * 3 + k, by * 5) > 0.45
              ? 0.26
              : 0;
          v = body + surface + foam;
        }
      }

      writeBlock(s, sup, bx, by, v);
    }
  }
}

function DitherLiquidInner(props: DitherSurfaceProps & { variant: DitherLiquidVariant }) {
  return <DitherSurface {...props} family="liquid" render={render} initialTime={16} />;
}

export const DitherLiquid = memo(DitherLiquidInner);
