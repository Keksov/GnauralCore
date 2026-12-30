/**
 * Per-platform subdir of our binaries: the worker's bundle (worker packaging plan, WP-D2) and the engine's build
 * (linux-macos, LMX-D2). A leaf on purpose: the UI tests' type program reaches it through gnaural-path.ts.
 */
export function workerPlatformDir(
  aPlatform: string = process.platform,
  aArch: string = process.arch,
): string {
  if (aPlatform === "win32") return "win64"
  if (aPlatform === "linux") return "linux-x86_64"
  if (aPlatform === "darwin") return aArch === "arm64" ? "macos-arm64" : "macos-x86_64"
  return `${aPlatform}-${aArch}`
}
