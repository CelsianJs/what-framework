// What Framework - Lightweight client-only island loader (zero hydration runtime)
// Uses `onLightMount` so this subpath never shadows `what-framework`'s core `onMount`.
export { registerLightIsland, mountLightIslands, onLightMount } from 'what-server/islands-lite';
