import { useState } from "react";
import type { ReactNode } from "react";
import { DEFAULT_VOICE_REFERENCE_ID, VOICE_PRESETS } from "../shared/voices";

interface VoicePickerProps {
  value: string;
  onChange: (referenceId: string) => void;
  disabled?: boolean;
  /** Shown in place of the Custom ID toggle while a call runs. */
  lockedNote?: ReactNode;
}

/** The twelve preset voices as chips, or a Fish Voice Library reference ID (empty: the service default). */
export function VoicePicker({ value, onChange, disabled, lockedNote }: VoicePickerProps) {
  const [customSelected, setCustomSelected] = useState(false);
  const [customId, setCustomId] = useState("");
  const knownVoice = VOICE_PRESETS.some((voice) => voice.id === value);
  const showCustom = customSelected || !knownVoice;

  const pickPreset = (id: string) => {
    if (showCustom) setCustomId(value);
    setCustomSelected(false);
    onChange(id);
  };
  const toggleCustom = () => {
    if (showCustom) {
      pickPreset(knownVoice ? value : DEFAULT_VOICE_REFERENCE_ID);
    } else {
      setCustomSelected(true);
      onChange(customId);
    }
  };

  return (
    <section>
      <div className="section-head">
        <h3>Voice</h3>
        <div className="trail">
          {disabled && lockedNote ? (
            lockedNote
          ) : (
            <button type="button" className="chip s24" aria-pressed={showCustom} onClick={toggleCustom}>
              <span className="label">Custom ID</span>
            </button>
          )}
        </div>
      </div>
      <div className="stack-8">
        <div className="voice-grid" role="radiogroup" aria-label="Voice preset">
          {VOICE_PRESETS.map((voice) => {
            const chosen = !showCustom && voice.id === value;
            return (
              <button
                key={voice.id}
                type="button"
                className="chip"
                role="radio"
                aria-checked={chosen}
                aria-pressed={chosen}
                disabled={disabled}
                title={voice.id === DEFAULT_VOICE_REFERENCE_ID ? `${voice.name} (default)` : voice.name}
                onClick={() => pickPreset(voice.id)}
              >
                <span className="label">{voice.name}</span>
              </button>
            );
          })}
        </div>
        {showCustom && (
          <div className="field">
            <label htmlFor="custom-voice-id">Custom voice ID</label>
            <div className="input code" aria-disabled={disabled || undefined}>
              <input
                id="custom-voice-id"
                type="text"
                spellCheck={false}
                value={value}
                disabled={disabled}
                placeholder="Voice Library ID (empty uses the service default)"
                onChange={(event) => {
                  setCustomId(event.target.value);
                  onChange(event.target.value);
                }}
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
