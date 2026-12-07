import type { IconType } from "react-icons";
import { LuCircleCheck, LuSparkles } from "react-icons/lu";

export type AiTextShowing = "ai" | "before";

/** All of the note's wording and icons, kept together so they are easy to change. */
export const AI_TEXT_NOTE: Record<AiTextShowing, { icon: IconType; text: string; action: string; announce: string }> = {
  ai: {
    icon: LuSparkles,
    text: "The AI rewrote this section. Your earlier text is saved.",
    action: "Put back my earlier text",
    announce: "The AI text is back.",
  },
  before: {
    icon: LuCircleCheck,
    text: "Your earlier text is back. The AI text is saved.",
    action: "Use the AI text again",
    announce: "Your earlier text is back.",
  },
};

export const AI_TEXT_SWITCH_FAILED = "Couldn't switch the text. Check your connection and try again.";
