"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import type { ChatUiPart } from "@/lib/hermes/chat-ui-parts";
import { ChatUiPresentation } from "./chat-ui-presentation";

export function ChatUiPartList({
  onIntent,
  parts,
}: {
  onIntent: (input: ChatUiIntent) => void;
  parts: ChatUiPart[];
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [slide, setSlide] = useState(0);
  const carousel = parts.filter((part) => part.presentation === "carousel");
  const inline = parts.filter((part) => part.presentation !== "carousel");

  function move(next: number) {
    const resolved = Math.min(carousel.length - 1, Math.max(0, next));
    setSlide(resolved);
    trackRef.current?.children[resolved]?.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "nearest",
      inline: "start",
    });
  }

  function syncSlide() {
    const track = trackRef.current;
    if (!track) return;
    const children = Array.from(track.children) as HTMLElement[];
    let nearest = 0;
    let distance = Number.POSITIVE_INFINITY;
    children.forEach((child, index) => {
      const nextDistance = Math.abs(child.offsetLeft - track.scrollLeft);
      if (nextDistance < distance) { distance = nextDistance; nearest = index; }
    });
    setSlide(nearest);
  }

  return (
    <div className="chat-ui-parts">
      {inline.map((part) => <ChatUiPresentation key={part.id} onIntent={onIntent} part={part} />)}
      {carousel.length > 0 ? (
        <section aria-label="Interactive result carousel" className="chat-ui-carousel">
          <header>
            <span>{slide + 1} of {carousel.length}</span>
            {carousel.length > 1 ? (
              <div>
                <button aria-label="Previous result" disabled={slide === 0} onClick={() => move(slide - 1)} type="button"><ChevronLeft aria-hidden="true" size={15} /></button>
                <button aria-label="Next result" disabled={slide === carousel.length - 1} onClick={() => move(slide + 1)} type="button"><ChevronRight aria-hidden="true" size={15} /></button>
              </div>
            ) : null}
          </header>
          <div className="chat-ui-carousel-track" onScroll={syncSlide} ref={trackRef}>
            {carousel.map((part) => (
              <div className="chat-ui-carousel-slide" key={part.id}>
                <ChatUiPresentation onIntent={onIntent} part={part} />
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
