export const SVG_RENDER_LIMITS = {
  svgBytes: 1024 * 1024,
  pixels: 2048 * 2048,
  imageSide: 4096,
  imageBytes: 10 * 1024 * 1024,
  imageBase64Bytes: 14 * 1024 * 1024,
  imagePixels: 4 * 1024 * 1024,
  imageCount: 16,
  textMeasurements: 4000,
  bodyBytes: 16 * 1024 * 1024,
  // Deadline for the main Worker's call to the renderer: the on-demand font wait cap (4 s) plus the renderer's
  // 5 s CPU limit, with headroom for transfer. Past it the API answers 504 svg_render_timeout.
  renderTimeoutMs: 15_000,
};
