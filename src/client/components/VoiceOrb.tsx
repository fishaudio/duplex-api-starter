import { createAvatar, palettes, shapes } from "@oreo-design/avatar";
import { useMemo } from "react";
import type { Theme } from "../useTheme";

function hashString(value: string): number {
  let sum = 0;
  for (const char of value) sum += char.charCodeAt(0);
  return sum;
}

/** A soft gradient orb for a voice, the same for the same voice ID, with a ring while it speaks. */
export function VoiceOrb({ seed, theme, speaking = false }: { seed: string; theme: Theme; speaking?: boolean }) {
  const src = useMemo(() => {
    const key = seed || "service-default";
    const n = hashString(key);
    return createAvatar({
      appearance: theme,
      background: null,
      drift: 8,
      palette: palettes[n % palettes.length].id,
      shape: shapes[n % shapes.length].id,
      size: 64,
      variantId: `speaker:${key}`,
    }).toDataUri();
  }, [seed, theme]);
  return (
    <span className={speaking ? "orb speaking" : "orb"} aria-hidden="true">
      <img alt="" src={src} />
    </span>
  );
}
