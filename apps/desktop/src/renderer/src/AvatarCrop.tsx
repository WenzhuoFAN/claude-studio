// Avatar crop: the picked image under a round frame. Drag to move, wheel / trackpad pinch / slider to zoom;
// the image always covers the frame. 确定 renders the framed square as a 512 px PNG (canvas, no deps).
import { useEffect, useRef, useState } from "react";

const STAGE = 320;
const D = 260; // frame diameter
const R = D / 2;
const C = STAGE / 2;
const OUT = 512;

interface View {
  s: number;
  x: number;
  y: number;
}

export function AvatarCrop({ src, color, onDone, onCancel, outputSize = OUT }: { src: string; color: string; onDone: (png: string) => void; onCancel: () => void; outputSize?: number }) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [err, setErr] = useState("");
  const [v, setV] = useState<View>({ s: 1, x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const prev = useRef<HTMLCanvasElement>(null);

  const minS = img ? Math.max(D / img.width, D / img.height) : 1;
  const maxS = minS * 8;

  /** keep the frame covered */
  const clamp = (n: View, im = img): View => {
    if (!im) return n;
    const lo = Math.max(D / im.width, D / im.height);
    const s = Math.min(Math.max(n.s, lo), lo * 8);
    const w = im.width * s;
    const h = im.height * s;
    return { s, x: Math.min(C - R, Math.max(C + R - w, n.x)), y: Math.min(C - R, Math.max(C + R - h, n.y)) };
  };
  const fit = (im: HTMLImageElement): View => {
    const s = Math.max(D / im.width, D / im.height);
    // portraits: frame a bit towards the top (faces are usually there)
    const top = im.height * s > D ? (im.height * s - D) * 0.15 : 0;
    return clamp({ s, x: C - (im.width * s) / 2, y: C - R - top }, im);
  };

  useEffect(() => {
    const im = new Image();
    im.onload = () => {
      setImg(im);
      setV(fit(im));
    };
    im.onerror = () => setErr("无法读取这张图片");
    im.src = src;
  }, [src]);

  /** zoom to `s`, keeping the stage point (px, py) still */
  const zoomTo = (s: number, px = C, py = C) =>
    setV((o) => {
      const k = Math.min(Math.max(s, minS), maxS) / o.s;
      return clamp({ s: o.s * k, x: px - (px - o.x) * k, y: py - (py - o.y) * k });
    });

  // wheel / trackpad pinch (ctrlKey) — not passive, so the page does not scroll
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
      setV((o) => {
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;
        const lo = img ? Math.max(D / img.width, D / img.height) : 1;
        const s = Math.min(Math.max(o.s * f, lo), lo * 8);
        const k = s / o.s;
        return clamp({ s, x: px - (px - o.x) * k, y: py - (py - o.y) * k });
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [img]);

  const render = (canvas: HTMLCanvasElement, size: number) => {
    if (!img) return;
    canvas.width = canvas.height = size;
    const g = canvas.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.clearRect(0, 0, size, size);
    g.drawImage(img, (C - R - v.x) / v.s, (C - R - v.y) / v.s, D / v.s, D / v.s, 0, 0, size, size);
  };
  useEffect(() => {
    if (prev.current) render(prev.current, 144);
  }, [img, v]);

  const ok = () => {
    const c = document.createElement("canvas");
    render(c, outputSize);
    onDone(c.toDataURL("image/png"));
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") (e.stopPropagation(), onCancel());
      if (e.key === "Enter") ok();
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  });

  return (
    <div className="modal-bg crop-bg" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal crop" role="dialog" aria-label="裁剪头像">
        <h3>裁剪头像</h3>
        {err ? (
          <div className="bad-text small">{err}</div>
        ) : (
          <div className="crop-body">
            <div
              ref={stage}
              className="crop-stage"
              style={{ width: STAGE, height: STAGE }}
              onPointerDown={(e) => {
                (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
                drag.current = { px: e.clientX, py: e.clientY, x: v.x, y: v.y };
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d) setV((o) => clamp({ ...o, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
              }}
              onPointerUp={() => (drag.current = null)}
              onPointerCancel={() => (drag.current = null)}
              onDoubleClick={() => img && setV(fit(img))}
            >
              {img && <img src={src} alt="" draggable={false} style={{ width: img.width * v.s, height: img.height * v.s, transform: `translate(${v.x}px, ${v.y}px)` }} />}
              <div className="crop-mask" style={{ ["--r" as any]: `${R}px`, ["--ring" as any]: color }} />
            </div>
            <div className="crop-side">
              <canvas ref={prev} className="crop-prev" style={{ borderColor: color }} />
              <span className="muted small">预览</span>
              <div className="muted small crop-tip">拖动调整位置，滚轮或双指缩放；双击恢复</div>
            </div>
          </div>
        )}
        <div className="row crop-zoom">
          <span className="muted small">缩放</span>
          <input type="range" min={0} max={1000} value={img ? Math.round((Math.log(v.s / minS) / Math.log(8)) * 1000) : 0} onChange={(e) => zoomTo(minS * Math.pow(8, Number(e.target.value) / 1000))} disabled={!img} />
          <button className="btn small" onClick={() => img && setV(fit(img))} disabled={!img}>
            重置
          </button>
        </div>
        <div className="row modal-actions">
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className="btn primary" onClick={ok} disabled={!img}>
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
