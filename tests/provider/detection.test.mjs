import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { detectProviders } from "../../apps/server/dist/provider-detection.js";

test("a harness whose executable env names an executable file is available even when PATH lacks the binary", (t) => {
  const envName = "OWL_AGY_EXECUTABLE";
  const previous = process.env[envName];
  const directory = mkdtempSync(path.join(tmpdir(), "owl-detection-"));
  t.after(() => {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const executable = path.join(directory, "fake-agy");
  writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const detect = () => detectProviders(
    [{ id: "agy", displayName: "Antigravity (agy)", harnessId: "agy" }],
    [{ id: "agy", binaryName: "owl-test-binary-not-on-path", executableEnv: envName }],
    {},
  )[0];

  delete process.env[envName];
  assert.equal(detect().available, false);

  process.env[envName] = executable;
  assert.deepEqual({ available: detect().available, detail: detect().detail }, { available: true, detail: executable });

  chmodSync(executable, 0o644);
  assert.equal(detect().available, false);

  process.env[envName] = directory;
  assert.equal(detect().available, false);
});

test("custom provider list includes saved URL and key source, but never the key", () => {
  const envName = "OWL_TEST_CUSTOM_PROVIDER_KEY";
  const previous = process.env[envName];
  process.env[envName] = "test-secret-value";
  try {
    const providers = detectProviders([], [], {
      example: {
        displayName: "Example",
        harnessId: "codex",
        backendUrl: "https://example.test/v1",
        apiKeySource: `env:${envName}`,
      },
    });
    assert.equal(providers[0].backendUrl, "https://example.test/v1");
    assert.equal(providers[0].apiKeySource, `env:${envName}`);
    assert.equal(providers[0].apiKeyConfigured, true);
    assert.equal(providers[0].apiKeyLast4, "alue");
    assert.equal(JSON.stringify(providers).includes("test-secret-value"), false);

    delete process.env[envName];
    const missingKeyProvider = detectProviders([], [], {
      example: { displayName: "Example", harnessId: "codex", apiKeySource: `env:${envName}` },
    })[0];
    assert.equal(missingKeyProvider.apiKeyConfigured, false);
    assert.equal(missingKeyProvider.apiKeyLast4, undefined);
  } finally {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
  }
});
