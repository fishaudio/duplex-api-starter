// Small controls in the Fish Audio style. Their looks live in styles/fish.css.
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from "react";
import { ChevronDown } from "lucide-react";

type ControlSize = 24 | 32 | 36 | 40 | 48;

function classes(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(" ");
}

interface ButtonLook {
  variant?: "primary" | "secondary" | "outline" | "ghost";
  size?: ControlSize;
  /** A leading icon. */
  icon?: ReactNode;
  /** A trailing icon. */
  iconRight?: ReactNode;
  /** Only the icon shows; `aria-label` names the button. */
  iconOnly?: boolean;
  destructive?: boolean;
}

function buttonClass(look: ButtonLook, className?: string): string {
  return classes(
    "btn",
    look.variant ?? "secondary",
    look.size && look.size !== 40 && `s${look.size}`,
    look.iconOnly && "icon-only",
    look.destructive && "destructive",
    className,
  );
}

export function Button({
  variant,
  size,
  icon,
  iconRight,
  iconOnly,
  destructive,
  className,
  children,
  ...rest
}: ButtonLook & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={buttonClass({ variant, size, iconOnly, destructive }, className)}
      title={iconOnly ? rest["aria-label"] : undefined}
      {...rest}
    >
      {icon}
      {!iconOnly && children !== undefined && <span className="label">{children}</span>}
      {iconRight}
    </button>
  );
}

/** A link that looks like a button; opens in a new tab. */
export function ButtonLink({
  variant,
  size,
  icon,
  iconRight,
  iconOnly,
  className,
  children,
  ...rest
}: ButtonLook & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      className={buttonClass({ variant, size, iconOnly }, className)}
      target="_blank"
      rel="noreferrer"
      title={iconOnly ? rest["aria-label"] : undefined}
      {...rest}
    >
      {icon}
      {!iconOnly && children !== undefined && <span className="label">{children}</span>}
      {iconRight}
    </a>
  );
}

export interface Choice<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
}

/** One value of a few, as a row of pills (Fish Segmented Control). */
export function Segmented<T extends string>({
  label,
  value,
  choices,
  onChange,
  size = 36,
  equal = false,
  disabled = false,
}: {
  label: string;
  value: T;
  choices: Array<Choice<T>>;
  onChange: (value: T) => void;
  size?: 32 | 36;
  equal?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className={classes("segmented", size === 32 && "s32", equal && "equal")} role="radiogroup" aria-label={label}>
      {choices.map((choice) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={choice.value === value}
          disabled={disabled || choice.disabled}
          title={choice.title}
          onClick={() => onChange(choice.value)}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  label,
  checked,
  onChange,
  size = 24,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  size?: 16 | 24;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={classes("switch", size === 16 && "s16")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

/** A native select dressed as the Fish Select trigger. */
export function SelectField<T extends string>({
  label,
  value,
  choices,
  onChange,
  size = 36,
  mono = false,
  disabled = false,
}: {
  label: string;
  value: T;
  choices: Array<Choice<T>>;
  onChange: (value: T) => void;
  size?: 32 | 36;
  mono?: boolean;
  disabled?: boolean;
}) {
  return (
    <span className="select-wrap">
      <select
        className={classes("select", size === 32 && "s32", mono && "mono")}
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value} disabled={choice.disabled}>
            {typeof choice.label === "string" ? choice.label : choice.value}
          </option>
        ))}
      </select>
      <ChevronDown className="ic select-chevron" aria-hidden="true" />
    </span>
  );
}

export function Badge({
  tone = "default",
  outline = false,
  size = 20,
  mono = false,
  className,
  children,
  title,
}: {
  tone?: "default" | "success" | "warning" | "error" | "info";
  outline?: boolean;
  size?: 16 | 20 | 24;
  mono?: boolean;
  className?: string;
  children: ReactNode;
  title?: string;
}) {
  return (
    <span
      className={classes(
        "badge",
        tone !== "default" && tone,
        outline && "outline",
        size !== 20 && `s${size}`,
        mono && "mono",
        className,
      )}
      title={title}
    >
      {children}
    </span>
  );
}

/** Twelve level bars, lit from the left (the Agents test-call meter). `db` is dBFS; −60 is empty. */
export function LevelMeter({ db, label }: { db: number; label: string }) {
  const level = Math.max(0, Math.min(1, 1 + db / 60));
  const lit = Math.round(level * 12);
  return (
    <span className="meter" role="meter" aria-label={label} aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.round(Math.max(-60, db))}>
      {Array.from({ length: 12 }, (_, i) => (
        <i key={i} className={i < lit ? "on" : undefined} />
      ))}
    </span>
  );
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
