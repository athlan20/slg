import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { clamp, home, type Camera } from './realmLayout';

type Point = { x: number; y: number };

function gesture(points: Map<number, Point>) {
  const [a, b = a] = points.values();
  return { x: (a.x+b.x)/2, y: (a.y+b.y)/2, distance: Math.hypot(b.x-a.x, b.y-a.y) };
}

export function useRealmCamera() {
  const ref = useRef<HTMLDivElement>(null);
  const points = useRef(new Map<number, Point>());
  const dragged = useRef(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(home);

  function change(ratio: number, from?: Point, to = from) {
    const bounds = ref.current?.getBoundingClientRect();
    if (!bounds) return;
    const { width, height, left, top } = bounds;
    setCamera((current: Camera) => {
      const zoom = Math.max(1, Math.min(6, current.zoom * ratio));
      const k = zoom/current.zoom;
      const dx = from && to ? to.x-from.x + (from.x-left-width/2)*(1-k) : 0;
      const dy = from && to ? to.y-from.y + (from.y-top-height/2)*(1-k) : 0;
      return { zoom, x: clamp(current.x*k+dx, width*(zoom-1)/2), y: clamp(current.y*k+dy, height*(zoom-1)/2) };
    });
  }

  useLayoutEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) {
        setSize({ width, height });
        setCamera(home);
      }
    });
    observer.observe(el);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      change(Math.exp(-clamp(e.deltaY, 200)*0.002), { x: e.clientX, y: e.clientY });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener('wheel', wheel);
    };
  }, []);

  const release = (e: PointerEvent) => { points.current.delete(e.pointerId); };
  const handlers = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (e.button !== 0) return;
      dragged.current = points.current.size > 0;
      (e.target as Element).setPointerCapture(e.pointerId);
      points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    },
    onPointerMove(e: PointerEvent) {
      const active = points.current;
      const start = active.get(e.pointerId);
      if (!start) return;
      if (!dragged.current && Math.hypot(e.clientX-start.x, e.clientY-start.y) < 5) return;
      dragged.current = true;
      const before = gesture(active);
      active.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const after = gesture(active);
      change(before.distance && after.distance ? after.distance/before.distance : 1, before, after);
    },
    onPointerCancel: release,
    onLostPointerCapture: release,
    onPointerUp: release,
  };
  return { ref, camera, size, handlers, dragged, change, reset: () => setCamera(home) };
}
