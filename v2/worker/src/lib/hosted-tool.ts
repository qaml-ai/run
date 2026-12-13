import type { z } from "zod";

export type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type Scope = { scope: string | readonly string[] };
type Capped = Scope & { skipCap?: boolean };
type Options = Capped & { disallowOAuth?: boolean };
export type Signal = { signal: AbortSignal };

export type RegisterFn<Extra extends unknown[] = [], Opts extends Scope = Options> = <S extends z.ZodRawShape>(
  name: string, title: string, description: string, inputSchema: z.ZodObject<S>, annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>, ...extra: Extra) => Promise<unknown>,
  options: Opts,
) => void;

export type CodingRegister = RegisterFn<[Signal], Capped>;

// Swarms and workflows register raw shapes and can send progress notifications.
export type RawRegister<Extra, Opts extends Scope = Capped, Ann = ToolAnn> = <S extends z.ZodRawShape>(
  name: string, title: string, description: string, inputSchema: S, annotations: Ann,
  handler: (args: z.infer<z.ZodObject<S>>, extra: Extra) => Promise<unknown>,
  options: Opts,
) => void;

export type WorkflowRegister<Extra> = RawRegister<Extra, Scope, Omit<ToolAnn, "idempotentHint">>;
