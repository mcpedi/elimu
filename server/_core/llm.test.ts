import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const completionResponse = {
  id: "test-completion",
  created: 0,
  model: "gpt-5-mini",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello." },
      finish_reason: "stop",
    },
  ],
};

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BUILT_IN_FORGE_API_KEY", "");
  vi.stubEnv("BUILT_IN_FORGE_API_URL", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("OPENAI_API_BASE", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(completionResponse), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("LLM provider configuration", () => {
  it("uses the OpenAI-compatible key and normalizes a versioned base URL", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    vi.stubEnv("OPENAI_API_BASE", "https://llm.example.test/v1/");
    const { invokeLLM } = await import("./llm");

    await invokeLLM({
      model: "gpt-5-mini",
      maxTokens: 1200,
      messages: [{ role: "user", content: "Hello" }],
    });

    expect(fetch).toHaveBeenCalledWith(
      "https://llm.example.test/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer openai-test-key",
        }),
      })
    );
    const requestInit = vi.mocked(fetch).mock.calls[0]?.[1];
    const requestBody = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
    expect(requestBody.max_completion_tokens).toBe(1200);
    expect(requestBody.reasoning_effort).toBe("low");
    expect(requestBody.max_tokens).toBeUndefined();
  });

  it("prefers Manus Forge when its key is configured", async () => {
    vi.stubEnv("BUILT_IN_FORGE_API_KEY", "forge-test-key");
    vi.stubEnv("BUILT_IN_FORGE_API_URL", "https://forge.example.test/");
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    vi.stubEnv("OPENAI_API_BASE", "https://llm.example.test/v1");
    const { invokeLLM } = await import("./llm");

    await invokeLLM({
      model: "gpt-5-mini",
      messages: [{ role: "user", content: "Hello" }],
    });

    expect(fetch).toHaveBeenCalledWith(
      "https://forge.example.test/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer forge-test-key",
        }),
      })
    );
  });

  it("fails clearly when neither provider has a key", async () => {
    const { invokeLLM } = await import("./llm");

    await expect(
      invokeLLM({
        model: "gpt-5-mini",
        messages: [{ role: "user", content: "Hello" }],
      })
    ).rejects.toThrow("Configure BUILT_IN_FORGE_API_KEY or OPENAI_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });
});
