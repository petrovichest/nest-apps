import { type ReactNode, useId } from "react";

export function InlineFileButton({
  label,
  title,
  className,
  onPress,
  children,
}: {
  label: string;
  title?: string;
  className?: string;
  onPress(opener: HTMLElement): void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <>
      <span
        id={id}
        role="button"
        tabIndex={0}
        className={`download-link preview-link-open${className ? ` ${className}` : ""}`}
        aria-labelledby={`${id} ${id}-action`}
        title={title}
        onClick={(event) => onPress(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          if (event.key === "Enter" && !event.repeat) event.currentTarget.click();
        }}
        onKeyUp={(event) => {
          if (event.key !== " " || event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          event.currentTarget.click();
        }}
      >
        {children}
      </span>
      <span id={`${id}-action`} hidden>
        {label}
      </span>
    </>
  );
}
