/**
 * An error the agent should see as a tool result. `code` is stable for programs; the
 * message is written for the model and says what to do next. Optional `details` carries
 * structured recovery metadata (such as partial delivery state and completed counts).
 */
export class ToolError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "ToolError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
