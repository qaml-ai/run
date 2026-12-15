### OpenAI and Azure Responses use freeform bash and codemode calls

On Astra, Sol and Luna, the model now sends shell and JavaScript source directly to reduce repeated output in tool calls.
Stored calls and tool execution keep the same arguments, including the optional bash timeout. Other tools and providers
keep their existing request format.
