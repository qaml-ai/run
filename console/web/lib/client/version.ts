// The one-line switch between the v2 and v3 console clients. Flip to false to fall back to v2
// until the v3 switch is verified in production. Keep this module free of adapter imports: the shell reads it.
export const USE_V3: boolean = true;
