import twitterText from "twitter-text";

export const TWITTER_TEXT_MAX = 280;

export type TwitterTextValidation = {
  valid: boolean;
  weightedLength: number;
  max: number;
  remaining: number;
  code: "twitter_text_required" | "twitter_text_too_long" | "twitter_text_invalid" | null;
  message: string | null;
};

/** Shared by the provider and browser bundle. Never trims or rewrites text.
 * twitter-text supplies NFC normalization, URL recognition and emoji weights.
 * Keep the pinned library's default v3 rules instead of approximating them.
 */
export function validateTwitterText(text: string): TwitterTextValidation {
  const { valid, weightedLength } = twitterText.parseTweet(text);
  const result: TwitterTextValidation = {
    valid,
    weightedLength,
    max: TWITTER_TEXT_MAX,
    remaining: TWITTER_TEXT_MAX - weightedLength,
    code: null,
    message: null,
  };
  if (!text.trim()) {
    return { ...result, valid: false, code: "twitter_text_required", message: "X publish requires text." };
  }
  if (weightedLength > TWITTER_TEXT_MAX) {
    return {
      ...result,
      valid: false,
      code: "twitter_text_too_long",
      message: `X text exceeds 280 weighted characters (${weightedLength}/280). Shorten it by ${weightedLength - TWITTER_TEXT_MAX}.`,
    };
  }
  if (!valid) {
    return { ...result, code: "twitter_text_invalid", message: "X text contains characters that X does not accept." };
  }
  return result;
}
