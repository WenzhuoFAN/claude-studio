import { WorkspaceIcon } from "./WorkspaceIcon";
import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";

type Props = ComponentPropsWithoutRef<"textarea"> & {
  height?: number;
  onHeightChange: (height?: number) => void;
};

const minimum = 56;

export function ComposerInput({ height, onHeightChange, ...props }: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<{ id: number; y: number; start: number } | null>(null);
  // Keep pointer movement local. Only commit the final height to this draft.
  const [preview, setPreview] = useState<number>();
  const [size, setSize] = useState({ now: minimum, max: minimum });
  const manual = preview ?? height;

  useLayoutEffect(() => {
    const input = field.current!;
    // ChatView remounts when navigating, including when reopening the same
    // conversation. Its outer frame stays attached for the life of this draft.
    const frame = input.closest(".center")!.querySelector<HTMLElement>(".chat-frame")!;
    // The two panes share the space left by banners, attachments and the toolbar.
    const measure = () => {
      const now = input.offsetHeight;
      const max = now + Math.max(0, frame.offsetHeight - parseFloat(getComputedStyle(frame).minHeight));
      setSize((old) => (old.now === now && old.max === max ? old : { now, max }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(input);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const clamp = (n: number) => Math.round(Math.max(minimum, Math.min(size.max, n)));
  return (
    <>
      <div className="composer-resize" hidden={props.disabled}>
        <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>
        <div
          className="composer-grip"
          role="separator"
          tabIndex={0}
          aria-label="调整输入框高度"
          aria-orientation="horizontal"
          aria-controls="composer-message"
          aria-valuemin={minimum}
          aria-valuemax={size.max}
          aria-valuenow={size.now}
          aria-valuetext={`${size.now} 像素${manual === undefined ? "，自动高度" : ""}`}
          title="上下拖动或用 ↑ ↓ 调整高度，双击或按 Enter 恢复自动高度"
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, y: e.clientY, start: field.current!.offsetHeight };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d?.id === e.pointerId) setPreview(clamp(d.start + d.y - e.clientY));
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            if (d?.id === e.pointerId && e.clientY !== d.y) onHeightChange(clamp(d.start + d.y - e.clientY));
          }}
          onLostPointerCapture={(e) => {
            if (drag.current?.id !== e.pointerId) return;
            drag.current = null;
            setPreview(undefined);
          }}
          onDoubleClick={() => onHeightChange()}
          onKeyDown={(e) => {
            switch (e.key) {
              case "ArrowUp":
                onHeightChange(clamp(size.now + 32));
                break;
              case "ArrowDown":
                onHeightChange(clamp(size.now - 32));
                break;
              case "Home":
                onHeightChange(minimum);
                break;
              case "End":
                onHeightChange(size.max);
                break;
              case "Enter":
                onHeightChange();
                break;
              default:
                return;
            }
            e.preventDefault();
          }}
        />
        <button
          type="button"
          className={height === undefined ? "composer-expand" : "composer-auto"}
          title={height === undefined ? "展开输入框到最大可用高度" : "恢复随文字自动调整高度"}
          aria-label={height === undefined ? "展开输入框" : "自动高度"}
          onMouseDown={(e) => {
            if (document.activeElement === field.current) e.preventDefault();
          }}
          onClick={() => onHeightChange(height === undefined ? size.max : undefined)}
        >
          <WorkspaceIcon name={height === undefined ? "expand" : "collapse"} size={14} />
        </button>
      </div>
      <textarea
        {...props}
        id="composer-message"
        ref={field}
        aria-label="消息内容"
        className={manual === undefined ? "composer-autosize" : undefined}
        style={{ minHeight: minimum, height: manual }}
      />
    </>
  );
}
