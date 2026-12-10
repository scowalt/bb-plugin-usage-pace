import { afterAll, describe, expect, it } from "vitest";
import { createFakeAgy } from "../tests/fake-agy";
import { readAntigravityHealth } from "./antigravity-health";

const fake = createFakeAgy();
afterAll(() => fake.dispose());

describe("agy health", () => {
  const options = (command: string) => ({ acpLaunchSpec: { command } });

  it("reports the installed version as ready", async () => {
    expect(await readAntigravityHealth(options(fake.version("1.5.13")))).toEqual({
      supported: true,
      health: {
        status: "ready",
        statusMessage: null,
        accountEmail: null,
        planLabel: null,
        installedVersion: "1.5.13",
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
      },
    });
  });

  it("reports a missing binary as not installed", async () => {
    expect(await readAntigravityHealth(options(fake.missing()))).toMatchObject({
      supported: true,
      health: { status: "not_installed", installedVersion: null },
    });
  });

  it("does not report a binary that gave no version as missing", async () => {
    expect(await readAntigravityHealth(options(fake.version("")))).toMatchObject({
      supported: true,
      health: { status: "unknown", installedVersion: null },
    });
  });
});
