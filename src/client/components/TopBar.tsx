import { ArrowUpRight, Moon, Sun } from "lucide-react";
import { LINKS } from "../links";
import type { Theme } from "../useTheme";
import { Button, ButtonLink } from "./ui";

// The Fish Audio mark: a waveform of rounded bars, the lower right ones grey.
const MARK_BARS: Array<[number, number, number, boolean]> = [
  [38.1, 200, 19.4, false], [71, 202.7, 30.7, false], [103.9, 198.4, 77.4, false], [136.9, 192, 20, false],
  [136.9, 245.4, 58.3, false], [168.6, 235.1, 100.8, false], [200.6, 222.4, 102.2, false], [232.6, 204.1, 115.8, false],
  [264.5, 190.2, 120.1, false], [297.1, 181.9, 107.1, false], [328.9, 177, 87.8, false], [360.9, 175, 86.6, false],
  [392.9, 178.1, 75.4, false], [424.7, 185.2, 60.2, false], [456.7, 204.1, 38, false], [297.1, 299.3, 21.4, true],
  [328.9, 276.4, 46, true], [360.9, 270.7, 51.6, true], [392.9, 264.3, 52.1, true], [424.7, 256.6, 47.4, true],
  [456.7, 249.9, 27.1, true],
];

function FishMark() {
  return (
    <svg viewBox="30 168 452 176" aria-hidden="true">
      {MARK_BARS.map(([x, y, h, grey]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={16} height={h} rx={8} fill={grey ? "#7a7a7a" : "#000"} />
      ))}
    </svg>
  );
}

export function TopBar({
  ready,
  theme,
  onToggleTheme,
  onOpenSetup,
}: {
  ready: boolean | null;
  theme: Theme;
  onToggleTheme: () => void;
  onOpenSetup: () => void;
}) {
  return (
    <header className="topbar">
      <a className="brand" href="https://fish.audio" target="_blank" rel="noreferrer" aria-label="Fish Audio">
        <FishMark />
        <span>Fish Audio</span>
      </a>
      <span className="topbar-sep" aria-hidden="true">
        /
      </span>
      <span className="topbar-title truncate">Duplex API Starter</span>
      <div className="topbar-trailing">
        {ready !== null && (
          <button type="button" className="topbar-pill" onClick={onOpenSetup}>
            <span className={ready ? "dot success" : "dot warning"} />
            {ready ? (
              <>
                <span className="only-wide">config.toml ready</span>
                <span className="only-narrow">Ready</span>
              </>
            ) : (
              "Setup required"
            )}
          </button>
        )}
        <ButtonLink variant="ghost" size={32} href={LINKS.docs} iconRight={<ArrowUpRight className="ic" />} className="only-wide">
          Docs
        </ButtonLink>
        <Button
          variant="ghost"
          size={32}
          iconOnly
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          icon={theme === "dark" ? <Sun className="ic" /> : <Moon className="ic" />}
          onClick={onToggleTheme}
        />
      </div>
    </header>
  );
}
