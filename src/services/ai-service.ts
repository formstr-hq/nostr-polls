/**
 * AIService - Routstr client for translation, summaries and post enhancement.
 *
 * Routstr is an OpenAI-compatible inference network paid with Cashu. The node
 * and wallet are configured in AISettings / RoutstrSettings; this service only
 * turns the app's prompt-oriented helpers into chat completions.
 */

import { chat as routstrChat, getModels as getRoutstrModels } from "./routstr";

export interface AIResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

class AIService {
  /**
   * Get the model catalog from the configured Routstr node.
   */
  async getModels(): Promise<AIResponse<{ models: { name: string }[] }>> {
    try {
      const models = await getRoutstrModels();
      return {
        success: true,
        data: {
          models: models
            .filter((model) => model.enabled !== false)
            .map((model) => ({ name: model.id })),
        },
      };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message || "Failed to connect to the Routstr node",
      };
    }
  }

  /**
   * Generate text from a prompt.
   */
  async generate(params: {
    model: string;
    prompt: string;
    stream?: boolean;
  }): Promise<AIResponse<{ response: string }>> {
    try {
      if (!params.model || !params.prompt) {
        return { success: false, error: "model and prompt are required" };
      }
      const response = await routstrChat({
        model: params.model,
        messages: [{ role: "user", content: params.prompt }],
        maxTokens: 1024,
        temperature: 0.2,
      });
      return { success: true, data: { response } };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message || "Failed to generate response",
      };
    }
  }

  /**
   * Translate text via Routstr.
   */
  async translateText(params: {
    model: string;
    text: string;
    targetLang: string;
  }): Promise<
    AIResponse<{
      detectedLang: string;
      needsTranslation: boolean;
      translation: string;
    }>
  > {
    const prompt = `Detect the language of the following text and translate it to "${params.targetLang}".
Return ONLY a JSON object with no markdown:
{"detectedLang":"<iso-639-1>","needsTranslation":<true|false>,"translation":"<translated text>"}
If the text is already in ${params.targetLang}, set needsTranslation to false and translation to the original text.

Text:
${params.text}

JSON:`;

    const result = await this.generate({ model: params.model, prompt });
    if (!result.success || !result.data?.response) {
      return { success: false, error: result.error || "Translation failed" };
    }

    try {
      const jsonMatch = result.data.response.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        return {
          success: true,
          data: {
            detectedLang: parsed.detectedLang || "en",
            needsTranslation:
              parsed.needsTranslation === true ||
              parsed.needsTranslation === "true",
            translation: parsed.translation || params.text,
          },
        };
      }
    } catch {
      // fall through
    }

    // Fallback: return raw response as translation
    return {
      success: true,
      data: {
        detectedLang: "unknown",
        needsTranslation: true,
        translation: result.data.response.trim(),
      },
    };
  }

  /**
   * Batch detect languages for multiple texts.
   */
  async batchDetectLanguages(params: {
    model: string;
    texts: string[];
  }): Promise<AIResponse<string[]>> {
    if (!params.texts || params.texts.length === 0) {
      return { success: true, data: [] };
    }

    const prompt = `Detect the language of each text below. Return ONLY a JSON array of ISO 639-1 language codes in the same order, no markdown.

Texts:
${params.texts.map((t, i) => `${i + 1}. ${t}`).join("\n")}

JSON array:`;

    const result = await this.generate({ model: params.model, prompt });
    if (!result.success || !result.data?.response) {
      return { success: false, error: result.error || "Language detection failed" };
    }

    try {
      const jsonMatch = result.data.response.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const langs = JSON.parse(jsonMatch[0]);
        if (Array.isArray(langs)) return { success: true, data: langs };
      }
    } catch {
      // ignore
    }

    return { success: false, error: "Unexpected response format" };
  }

  /**
   * Enhance post with typo corrections and hashtag suggestions.
   */
  async enhancePost(params: {
    model: string;
    text: string;
  }): Promise<
    AIResponse<{
      typos: Array<{ original: string; correction: string; position: number }>;
      hashtags: string[];
      correctedText: string;
    }>
  > {
    const prompt = `You are a social media assistant. Analyze this post and suggest improvements.

IMPORTANT: Read the post carefully and suggest hashtags that are DIRECTLY related to the actual content and topics discussed in the post. DO NOT suggest generic or random hashtags.

Return ONLY a JSON object with this exact structure (no markdown, no extra text):

{
  "typos": [
    {"original": "wrong_word", "correction": "correct_word", "position": 0}
  ],
  "hashtags": ["specific", "relevant", "contextual"],
  "correctedText": "The corrected text"
}

Rules:
1. typos: Include spelling mistakes AND grammar errors (e.g., "your" vs "you're", "their" vs "there", subject-verb agreement, tense consistency, missing articles)
   - List each individual correction found
   - Include the exact wrong word/phrase and the correction
2. hashtags: Suggest 3-5 hashtags that are SPECIFICALLY about the topics mentioned in this post
   - Analyze what the post is actually about
   - Suggest hashtags that match those specific topics
   - DO NOT suggest generic hashtags like "life", "thoughts", "social"
   - If the post is about Bitcoin, suggest Bitcoin-related tags
   - If the post is about coding, suggest coding-related tags
   - Match the hashtags to the post's actual subject matter
3. correctedText: The text with ALL spelling and grammar corrections applied
   - Fix spelling mistakes
   - Fix grammar errors
   - Preserve the original meaning, tone, and style
   - Keep informal language if intentional (e.g., "gonna", "wanna" are okay)
4. Don't suggest hashtags already in the text

Post to analyze:
${params.text}

JSON:`;

    const result = await this.generate({ model: params.model, prompt });
    if (!result.success || !result.data?.response) {
      return { success: false, error: result.error || "Failed to generate suggestions" };
    }

    try {
      const jsonMatch = result.data.response.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const data = JSON.parse(jsonMatch[0]);
        return {
          success: true,
          data: {
            typos: data.typos || [],
            hashtags: data.hashtags || [],
            correctedText: data.correctedText || params.text,
          },
        };
      }
    } catch {
      // ignore
    }

    return {
      success: true,
      data: { typos: [], hashtags: [], correctedText: params.text },
    };
  }

  /**
   * Summarize long post content.
   */
  async summarizePost(params: {
    model: string;
    text: string;
  }): Promise<AIResponse<{ summary: string }>> {
    if (!params.model || !params.text) {
      return { success: false, error: "model and text are required" };
    }

    const prompt = `Summarize the following post in 2-3 concise sentences. Capture the main points and key ideas. Be clear and factual.

Post:
${params.text}

Summary:`;

    const result = await this.generate({ model: params.model, prompt });
    if (!result.success || !result.data?.response) {
      return { success: false, error: result.error || "Failed to generate summary" };
    }

    return { success: true, data: { summary: result.data.response.trim() } };
  }
}

export const aiService = new AIService();
