import type { ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./Icon";

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  icon: IconName;
  title: string;
  active?: boolean;
  size?: number;
}

export function IconButton({ icon, title, active, size = 16, className = "", ...rest }: Props) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      {...rest}
      className={`no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-fg disabled:text-disabled disabled:hover:bg-transparent disabled:hover:text-disabled ${active ? "!bg-selected !text-accent" : ""} ${className}`}
    >
      <Icon name={icon} size={size} />
    </button>
  );
}
