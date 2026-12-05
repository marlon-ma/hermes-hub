import Image from "next/image";

export type SaadMascotState =
  | "welcome"
  | "thinking"
  | "complete"
  | "attention"
  | "resting"
  | "working";

export function SaadMascot({
  state = "welcome",
  size = "hero",
  decorative = true,
  priority = false,
}: {
  state?: SaadMascotState;
  size?: "hero" | "compact" | "mini";
  decorative?: boolean;
  priority?: boolean;
}) {
  const alt = decorative ? "" : `Saad panda mascot — ${state}`;

  return (
    <div className="saad-mascot" data-size={size} data-state={state} aria-hidden={decorative || undefined}>
      <span className="saad-mascot-glow" />
      <Image
        className="saad-mascot-image"
        src={`/images/saad/saad-${state}-kufi.png`}
        alt={alt}
        width={1254}
        height={1254}
        sizes={size === "hero" ? "160px" : size === "compact" ? "86px" : "58px"}
        draggable={false}
        priority={priority || state === "welcome" || state === "working"}
      />
    </div>
  );
}
