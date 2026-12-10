declare module 'zapier-platform-schema' {
  export function validateAppDefinition(definition: unknown): { errors: Array<{ property: string; message: string }> };
}
