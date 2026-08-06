// ---------------------------------------------------------------------------
// LLM Provider type definitions
// ---------------------------------------------------------------------------

export interface LLMProvider {
    name: string;
    chat(params: ChatParams): Promise<ChatResponse>;
    isAvailable(): boolean;
    /** Context window size in tokens for the configured model. */
    contextWindow: number;
}

export interface ChatParams {
    messages: ChatMessage[];
    tools?: Tool[];
    systemPrompt?: string;
    maxTokens?: number;
    temperature?: number;
}

export interface ChatResponse {
    content: ContentBlock[];
    usage: { input_tokens: number; output_tokens: number };
    stop_reason: string | null;
    model: string;
    provider: string;
}

export interface ChatMessage {
    role: 'user' | 'assistant';
    content: string | ContentBlock[];
}

export interface ContentBlock {
    type: 'text' | 'tool_use' | 'tool_result';
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
    tool_use_id?: string;
    content?: string;
}

export interface Tool {
    name: string;
    description?: string;
    input_schema: Record<string, unknown>;
}

export interface ProviderConfig {
    name: string;
    apiKey: string;
    model: string;
    maxRetries?: number;
    timeoutMs?: number;
    /** Override context window size. If omitted, inferred from model name. */
    contextWindow?: number;
}
