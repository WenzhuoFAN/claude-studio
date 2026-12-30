// A circled ? next to a title: hover or keyboard focus shows the explanation in a bubble (Settings keeps only
// titles and controls on screen). The bubble is portaled to <body> so cards (overflow, blur, opacity) can't clip it.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function Help({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const icon = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !icon.current || !bubble.current) return setPos(null);
    const r = icon.current.getBoundingClientRect();
    const b = bubble.current.getBoundingClientRect();
    const m = 10;
    const left = Math.min(Math.max(m, r.left + r.width / 2 - b.width / 2), window.innerWidth - b.width - m);
    const below = r.bottom + 8;
    const top = below + b.height > window.innerHeight - m && r.top - 8 - b.height > m ? r.top - 8 - b.height : below;
    setPos({ left, top });
  }, [open]);
  return (
    <span
      ref={icon}
      className={"help" + (open ? " open" : "")}
      tabIndex={0}
      role="button"
      aria-label="说明"
      aria-expanded={open}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setOpen(false))}
      onClick={(e) => e.preventDefault()}
    >
      ?
      {open &&
        createPortal(
          <div ref={bubble} className={"help-bubble" + (wide ? " wide" : "")} role="tooltip" style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}>
            {children}
          </div>,
          icon.current?.closest("dialog[open]") ?? document.body,
        )}
    </span>
  );
}
