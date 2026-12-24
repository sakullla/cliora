import { spawn as nodeSpawn } from "node:child_process";

// A minimal stand-in for cross-spawn. The bridge only reaches for it on Windows, for a
// `.cmd`/`.bat` shim (shouldUseShellForPiCommand). Node refuses to start such a shim
// directly (spawn EINVAL), so the shim runs through cmd.exe as cross-spawn does;
// everything else is a plain spawn. Arguments here come from the tests themselves.
export default function spawn(command, args = [], options = {}) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map((part) => `"${String(part).replace(/"/g, '""')}"`).join(" ");
    return nodeSpawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true });
  }
  return nodeSpawn(command, args, options);
}
