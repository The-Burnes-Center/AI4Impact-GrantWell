import React from "react";
import { AI_TEXT_NOTE, type AiTextShowing } from "./ai-text-note-copy";

interface AiTextNoteProps {
  showing: AiTextShowing;
  busy: boolean;
  onSwitch: () => void;
}

/**
 * Offers a one-step swap between the AI's text and the text it replaced, for the open
 * section only; the editor toolbar's Undo and Redo stay for typing.
 */
const AiTextNote: React.FC<AiTextNoteProps> = ({ showing, busy, onSwitch }) => {
  const { icon: Icon, text, action } = AI_TEXT_NOTE[showing];
  return (
    <div className="gw-alert gw-alert--brand se-ai-note">
      <Icon size={16} aria-hidden="true" className="se-ai-note__icon" />
      <span>{text}</span>
      {/* aria-disabled while working, so the pressed button keeps keyboard focus. */}
      <button
        type="button"
        className="gw-btn gw-btn--secondary gw-btn--slim se-ai-note__btn"
        onClick={() => !busy && onSwitch()}
        aria-disabled={busy || undefined}
      >
        {action}
      </button>
    </div>
  );
};

export default AiTextNote;
