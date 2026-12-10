import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createFakeAgy() {
  const dir = mkdtempSync(join(tmpdir(), "fake-agy-"));
  let count = 0;

  function executable(body: string): string {
    const path = join(dir, `agy-${count++}`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  return {
    version: (output: string) => executable(`[ "$*" = "--version" ] || exit 2\nprintf '%s\\n' '${output}'`),
    missing: () => join(dir, "does-not-exist"),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
