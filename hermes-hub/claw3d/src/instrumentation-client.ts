// Next runs this module in the browser before app code hydrates, which is
// exactly where the base-path shim must install (before Claw3D's first
// hardcoded fetch("/api/...") / GLTF / Phaser load). Importing the shim from
// the server component layout.tsx does NOT work — that module is evaluated
// server-side and excluded from the client bundle, so its window guard never
// runs. See src/lib/hub/base-path-shim.ts for what it does and why.
import "@/lib/hub/base-path-shim";
