import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  // claw3d is a vendored standalone app with its own tsconfig/eslint setup.
  globalIgnores([".netlify/**", ".next/**", ".next-ui/**", "next-env.d.ts", "claw3d/**"]),
]);
